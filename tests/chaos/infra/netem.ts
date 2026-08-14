import { config } from '../config';
import { logger } from '../logger';
import { errorMessage } from '../util';

import { buildImage, imageDigest, runInNetworkNamespace, runInNetworkNamespaceOrThrow } from './docker';

const log = logger.child('netem');

/** Address used to discover the egress interface when targeting an external deployment. */
export const EXTERNAL_ROUTE_PROBE = '1.1.1.1';

/** The bridge's static address in the bundled SUT; see docker/docker-compose.sut.yml. */
export const MANAGED_BRIDGE_IP = '10.77.0.12';

/** Impairments a single fault asks for. */
export interface INetemParams {
    /** Added one-way delay in milliseconds. */
    delayMs?: number;

    /** Random variation around the added delay, in milliseconds. */
    jitterMs?: number;

    /** Percentage of packets to drop, 0 to 100. */
    lossPct?: number;

    /** Rate ceiling in kilobits per second. */
    rateKbit?: number;
}

/** An interface in a container's network namespace. */
export interface ITarget {
    container: string;
    iface: string;
}

/**
 * Discovers which interface in a container's namespace carries traffic towards an address.
 *
 * Read from the routing table rather than assumed to be `eth0`, so the network faults keep working if
 * a container is attached to more than one network. Runs in the sidecar because neither the browser
 * image nor `jitsi/jvb` ships `ip`.
 *
 * @param {string} container - The container whose namespace to inspect.
 * @param {string} towards - An address the traffic of interest is destined for.
 * @returns {Promise<string>} The interface name.
 */
export async function resolveInterface(container: string, towards: string): Promise<string> {
    const byRoute = await runInNetworkNamespace(container, [ 'ip', '-o', 'route', 'get', towards ]);
    const match = /\bdev\s+(\S+)/.exec(byRoute.stdout);

    if (byRoute.code === 0 && match) {
        return match[1];
    }

    // Fall back to the default route, then to the conventional name, so an unexpected routing table
    // degrades to something usable rather than aborting the run.
    const byDefault = await runInNetworkNamespace(container, [ 'ip', '-o', 'route', 'show', 'default' ]);
    const defaultMatch = /\bdev\s+(\S+)/.exec(byDefault.stdout);

    if (defaultMatch) {
        log.warn(`Could not route to ${towards} from ${container}; using the default route interface`);

        return defaultMatch[1];
    }

    log.warn(`Could not determine the data interface of ${container}; assuming eth0`);

    return 'eth0';
}

/**
 * Reads the default gateway in a container's namespace.
 *
 * Taking an interface down discards the routes through it, and the kernel only restores the connected
 * subnet route when it comes back up. The network interface fault captures the gateway before it
 * disconnects so that healing can put the default route back.
 *
 * @param {string} container - The container whose namespace to inspect.
 * @returns {Promise<string | undefined>} The gateway address, when there is one.
 */
export async function resolveDefaultGateway(container: string): Promise<string | undefined> {
    const result = await runInNetworkNamespace(container, [ 'ip', '-o', 'route', 'show', 'default' ]);
    const match = /\bdefault\s+via\s+(\S+)/.exec(result.stdout);

    return match ? match[1] : undefined;
}

/**
 * Applies `tc netem` impairments to container network namespaces.
 *
 * A namespace has one root qdisc, so several faults cannot each own it. The controller therefore
 * keeps the set of impairments currently requested for an interface and recomputes a single combined
 * qdisc whenever that set changes. Faults may then overlap freely, and the scheduler does not need to
 * know that two of them happen to share an interface.
 *
 * Impairment applies to the interface's **egress** only. Ingress shaping would need an `ifb` device
 * and a `mirred` redirect, which depends on a kernel module that is not reliably present in CI. That
 * is not a gap in coverage, because the harness impairs the two directions from the two ends: a fault
 * on a browser container degrades that client's uplink, which shows up as every *other* participant
 * losing that sender, and a fault on the bridge degrades the downlink of everyone at once. Which of
 * the two a given fault is doing is recorded in its `direction` parameter.
 */
export class NetemController {
    private readonly _requested = new Map<string, Map<string, INetemParams>>();
    private _imageReady = false;

    /**
     * Builds the sidecar image, unless it is already present.
     *
     * Called once per run, before any fault is injected, so that the first fault is not delayed by an
     * image build and a build failure surfaces during setup instead of mid-scenario.
     *
     * @returns {Promise<void>}
     */
    async prepare(): Promise<void> {
        if (this._imageReady) {
            return;
        }

        if (await imageDigest(config.docker.netadminImage) === undefined) {
            log.info(`Building ${config.docker.netadminImage}`);
            await buildImage('Dockerfile.netadmin', config.docker.netadminImage);
        }

        this._imageReady = true;
    }

    /**
     * Adds or updates one fault's contribution to an interface's impairment.
     *
     * @param {ITarget} target - The container and interface to impair.
     * @param {string} faultId - The fault requesting the impairment.
     * @param {INetemParams} params - What it asks for.
     * @returns {Promise<void>}
     */
    async apply(target: ITarget, faultId: string, params: INetemParams): Promise<void> {
        const key = NetemController._key(target);
        const perFault = this._requested.get(key) ?? new Map<string, INetemParams>();

        perFault.set(faultId, params);
        this._requested.set(key, perFault);

        await this._reconcile(target, perFault);
    }

    /**
     * Removes one fault's contribution, restoring or recomputing the interface.
     *
     * @param {ITarget} target - The container and interface.
     * @param {string} faultId - The fault being healed.
     * @returns {Promise<void>}
     */
    async remove(target: ITarget, faultId: string): Promise<void> {
        const key = NetemController._key(target);
        const perFault = this._requested.get(key);

        if (!perFault) {
            return;
        }

        perFault.delete(faultId);

        if (perFault.size === 0) {
            this._requested.delete(key);
            await this._clear(target);

            return;
        }

        await this._reconcile(target, perFault);
    }

    /**
     * Removes every impairment the controller has applied.
     *
     * Used on teardown and on an aborted run, so a crash cannot leave a machine with a shaped
     * interface. Never throws.
     *
     * @returns {Promise<void>}
     */
    async clearAll(): Promise<void> {
        const targets = [ ...this._requested.keys() ].map(key => NetemController._parse(key));

        this._requested.clear();

        for (const target of targets) {
            await this._clear(target);
        }
    }

    /**
     * Combines several faults' requests into one set of impairments.
     *
     * Loss and jitter take the worst value, delays add up (two hops of latency really are additive)
     * and the rate ceiling takes the tightest limit.
     *
     * @param {Iterable<INetemParams>} requests - The active requests.
     * @returns {INetemParams} The combined impairment.
     */
    private static _combine(requests: Iterable<INetemParams>): INetemParams {
        const combined: INetemParams = {};

        for (const request of requests) {
            if (request.lossPct !== undefined) {
                combined.lossPct = Math.max(combined.lossPct ?? 0, request.lossPct);
            }
            if (request.delayMs !== undefined) {
                combined.delayMs = (combined.delayMs ?? 0) + request.delayMs;
            }
            if (request.jitterMs !== undefined) {
                combined.jitterMs = Math.max(combined.jitterMs ?? 0, request.jitterMs);
            }
            if (request.rateKbit !== undefined) {
                combined.rateKbit = Math.min(combined.rateKbit ?? Number.MAX_SAFE_INTEGER, request.rateKbit);
            }
        }

        return combined;
    }

    /**
     * Builds the `tc` arguments for a set of impairments.
     *
     * @param {INetemParams} params - The impairments.
     * @returns {string[]} The netem arguments.
     */
    private static _netemArgs(params: INetemParams): string[] {
        const args: string[] = [];

        if (params.delayMs !== undefined && params.delayMs > 0) {
            args.push('delay', `${params.delayMs}ms`);

            if (params.jitterMs !== undefined && params.jitterMs > 0) {
                args.push(`${params.jitterMs}ms`);
            }
        }

        if (params.lossPct !== undefined && params.lossPct > 0) {
            args.push('loss', `${params.lossPct}%`);
        }

        if (params.rateKbit !== undefined && params.rateKbit > 0) {
            args.push('rate', `${params.rateKbit}kbit`);
        }

        return args;
    }

    /**
     * Builds the map key for a target.
     *
     * @param {ITarget} target - The target.
     * @returns {string} The key.
     */
    private static _key(target: ITarget): string {
        return `${target.container} ${target.iface}`;
    }

    /**
     * Reverses `_key`.
     *
     * @param {string} key - The key.
     * @returns {ITarget} The target.
     */
    private static _parse(key: string): ITarget {
        const [ container, iface ] = key.split(' ');

        return {
            container,
            iface
        };
    }

    /**
     * Writes the combined impairment for an interface.
     *
     * @param {ITarget} target - The container and interface.
     * @param {Map<string, INetemParams>} perFault - The active requests.
     * @returns {Promise<void>}
     */
    private async _reconcile(target: ITarget, perFault: Map<string, INetemParams>): Promise<void> {
        await this.prepare();

        const args = NetemController._netemArgs(NetemController._combine(perFault.values()));

        if (args.length === 0) {
            await this._clear(target);

            return;
        }

        // `replace` acts as `add` when there is no root qdisc yet, so one command covers both the
        // first fault on an interface and every recomputation after that.
        await runInNetworkNamespaceOrThrow(target.container, [
            'tc', 'qdisc', 'replace', 'dev', target.iface, 'root', 'netem', ...args
        ]);
        log.debug(`${target.container} ${target.iface}: netem ${args.join(' ')}`);
    }

    /**
     * Removes the root qdisc from an interface.
     *
     * @param {ITarget} target - The container and interface.
     * @returns {Promise<void>}
     */
    private async _clear(target: ITarget): Promise<void> {
        try {
            // Deleting an absent qdisc is an error in tc, and a harmless one here, so the exit code
            // is inspected rather than thrown on.
            const result = await runInNetworkNamespace(target.container, [
                'tc', 'qdisc', 'del', 'dev', target.iface, 'root'
            ]);

            if (result.code === 0) {
                log.debug(`${target.container} ${target.iface}: netem cleared`);
            }
        } catch (error) {
            log.warn(`Could not clear netem on ${target.container} ${target.iface}: ${errorMessage(error)}`);
        }
    }
}
