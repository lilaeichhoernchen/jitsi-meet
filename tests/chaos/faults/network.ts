import { runInNetworkNamespace, runInNetworkNamespaceOrThrow } from '../infra/docker';
import { INetemParams, ITarget, resolveDefaultGateway, resolveInterface } from '../infra/netem';
import { logger } from '../logger';

import { Fault, IFaultRuntime } from './types';

const log = logger.child('faults');

/**
 * Address the bridge's traffic is routed towards when discovering its interface. Any client address
 * in the conference subnet resolves the same interface, so the gateway is used as a stable stand-in.
 */
const BRIDGE_ROUTE_PROBE = '10.77.0.1';

/**
 * Base class for the three `tc netem` impairments.
 *
 * Impairment applies to the target interface's egress, which means the direction depends on which end
 * the fault is applied to: on a browser container it degrades that client's uplink, so the *other*
 * participants stop receiving that sender; on the bridge it degrades the downlink of everyone at
 * once. Both are realistic, and between them the two directions are covered. See infra/netem.ts for
 * why ingress shaping is deliberately not used.
 */
abstract class NetemFault extends Fault {
    /**
     * The impairment this fault contributes.
     *
     * @returns {INetemParams} The impairment.
     */
    protected abstract _params(): INetemParams;

    /**
     * Applies the impairment.
     *
     * @param {IFaultRuntime} runtime - The runtime.
     * @returns {Promise<void>}
     */
    async inject(runtime: IFaultRuntime): Promise<void> {
        await runtime.netem.apply(await this._target(runtime), this.spec.id, this._params());
    }

    /**
     * Withdraws the impairment.
     *
     * @param {IFaultRuntime} runtime - The runtime.
     * @returns {Promise<void>}
     */
    async heal(runtime: IFaultRuntime): Promise<void> {
        await runtime.netem.remove(await this._target(runtime), this.spec.id);
    }

    /**
     * Resolves the container and interface to impair.
     *
     * @param {IFaultRuntime} runtime - The runtime.
     * @returns {Promise<ITarget>} The target.
     */
    protected async _target(runtime: IFaultRuntime): Promise<ITarget> {
        if (this.spec.scope === 'bridge') {
            const container = runtime.sut.containerName('jvb');

            return {
                container,
                iface: await resolveInterface(container, BRIDGE_ROUTE_PROBE)
            };
        }

        const group = runtime.fleet.group(this._groupIndex());

        return {
            container: group.containerName,
            iface: group.dataInterface
        };
    }

    /**
     * Whether the impairment degrades what the target sends or what everyone receives.
     *
     * @returns {string} 'uplink' or 'downlink'.
     */
    protected _direction(): string {
        return this.spec.scope === 'bridge' ? 'downlink' : 'uplink';
    }
}

/** Drops a percentage of packets on the target's egress. */
export class PacketLossFault extends NetemFault {
    /**
     * @returns {string} The description.
     */
    override describe(): string {
        return `${this._number('lossPct')}% packet loss on the ${this._direction()} of ${this.spec.target}`;
    }

    /**
     * @returns {INetemParams} The impairment.
     */
    protected override _params(): INetemParams {
        return {
            lossPct: this._number('lossPct')
        };
    }
}

/** Adds one-way delay, with jitter, on the target's egress. */
export class PacketLatencyFault extends NetemFault {
    /**
     * @returns {string} The description.
     */
    override describe(): string {
        const jitter = this.spec.params.jitterMs;

        return `${this._number('delayMs')}ms added latency`
            + `${typeof jitter === 'number' && jitter > 0 ? ` (±${jitter}ms)` : ''}`
            + ` on the ${this._direction()} of ${this.spec.target}`;
    }

    /**
     * @returns {INetemParams} The impairment.
     */
    protected override _params(): INetemParams {
        const jitter = this.spec.params.jitterMs;

        return {
            delayMs: this._number('delayMs'),
            jitterMs: typeof jitter === 'number' ? jitter : undefined
        };
    }
}

/** Caps the rate available on the target's egress. */
export class BandwidthLimitFault extends NetemFault {
    /**
     * @returns {string} The description.
     */
    override describe(): string {
        return `${this._number('rateKbit')}kbit/s cap on the ${this._direction()} of ${this.spec.target}`;
    }

    /**
     * @returns {INetemParams} The impairment.
     */
    protected override _params(): INetemParams {
        return {
            rateKbit: this._number('rateKbit')
        };
    }
}

/**
 * Blocks the bridge's UDP media port.
 *
 * This is the fault that reproduces the single most common Jitsi deployment failure: a firewall that
 * permits the signalling path over TCP 443 while dropping UDP 10000, so a conference forms and then
 * carries no media. Both directions are dropped, because blocking only the inbound direction would
 * leave the bridge transmitting into a void and muddy the diagnosis.
 *
 * With no TURN server in the bundled deployment there is no relay to fall back to, which is the
 * situation the TURN_FALLBACK_UNAVAILABLE rule reports on.
 */
export class UdpBlockFault extends Fault {
    /**
     * @returns {string} The description.
     */
    override describe(): string {
        return `UDP/${this._number('port')} blocked at the bridge`;
    }

    /**
     * Inserts the drop rules.
     *
     * @param {IFaultRuntime} runtime - The runtime.
     * @returns {Promise<void>}
     */
    async inject(runtime: IFaultRuntime): Promise<void> {
        const container = runtime.sut.containerName('jvb');

        for (const rule of this._rules()) {
            await runInNetworkNamespaceOrThrow(container, [ 'iptables', '-I', ...rule ]);
        }
    }

    /**
     * Removes the drop rules.
     *
     * @param {IFaultRuntime} runtime - The runtime.
     * @returns {Promise<void>}
     */
    async heal(runtime: IFaultRuntime): Promise<void> {
        const container = runtime.sut.containerName('jvb');

        for (const rule of this._rules()) {
            // Deleting an absent rule exits non-zero, which is fine: healing has to be idempotent
            // because it also runs after a partially applied injection.
            const result = await runInNetworkNamespace(container, [ 'iptables', '-D', ...rule ]);

            if (result.code !== 0) {
                log.debug(`iptables -D ${rule.join(' ')} exited ${result.code} (already absent?)`);
            }
        }
    }

    /**
     * The rules to add and remove.
     *
     * The add and remove paths build them from one place so the specifications match exactly, which
     * is what lets `iptables -D` find the rule again.
     *
     * @returns {string[][]} Rule specifications, without the -I/-D verb.
     */
    private _rules(): string[][] {
        const port = String(this._number('port'));

        return [
            [ 'INPUT', '-p', 'udp', '--dport', port, '-j', 'DROP' ],
            [ 'OUTPUT', '-p', 'udp', '--sport', port, '-j', 'DROP' ]
        ];
    }
}

/**
 * Takes a browser container's network interface down.
 *
 * This is the only fault that also disconnects the harness from the affected browsers, because the
 * WebDriver control channel runs over the same interface. That is handled rather than avoided:
 *
 *   * The in-page collector keeps sampling throughout and its buffer is drained once the interface is
 *     back, so the outage window is measured accurately rather than inferred.
 *   * Healing goes through the Docker daemon, not the container's network, so it works while the
 *     interface is down.
 *   * A detached watchdog is armed *before* the interface goes down, so a harness crash mid-fault
 *     cannot leave a container permanently disconnected.
 *
 * Bringing an interface up does not restore the routes that were discarded with it. The kernel
 * re-adds the connected subnet route because the address is still configured, but the default route
 * has to be put back explicitly, which is why the gateway is captured before disconnecting.
 */
export class NicDownFault extends Fault {
    private _gateway?: string;

    /**
     * @returns {boolean} True; this fault cuts the control channel by design.
     */
    override get breaksControlChannel(): boolean {
        return true;
    }

    /**
     * @returns {string} The description.
     */
    override describe(): string {
        return `network interface down for client group ${this.spec.target}`;
    }

    /**
     * Arms the watchdog and disconnects the interface.
     *
     * @param {IFaultRuntime} runtime - The runtime.
     * @returns {Promise<void>}
     */
    async inject(runtime: IFaultRuntime): Promise<void> {
        const group = runtime.fleet.group(this._groupIndex());
        const { containerName, dataInterface } = group;

        this._gateway = await resolveDefaultGateway(containerName);

        // Armed first: if the harness dies between here and the next statement, the interface still
        // comes back. The grace period is generous because it only matters when the harness is gone.
        const watchdogSeconds = Math.ceil(this.spec.durationMs / 1_000) + 60;
        const watchdog = await runInNetworkNamespace(containerName, [
            'sh', '-c', `sleep ${watchdogSeconds}; ${this._restoreScript(dataInterface)}`
        ], { detach: true });

        if (watchdog.code !== 0) {
            throw new Error(`Could not arm the recovery watchdog for ${containerName}: ${watchdog.stderr.trim()}`);
        }

        await runInNetworkNamespaceOrThrow(containerName, [
            'ip', 'link', 'set', 'dev', dataInterface, 'down'
        ]);
    }

    /**
     * Reconnects the interface and restores its default route.
     *
     * @param {IFaultRuntime} runtime - The runtime.
     * @returns {Promise<void>}
     */
    async heal(runtime: IFaultRuntime): Promise<void> {
        const group = runtime.fleet.group(this._groupIndex());
        const result = await runInNetworkNamespace(group.containerName, [
            'sh', '-c', this._restoreScript(group.dataInterface)
        ]);

        if (result.code !== 0) {
            log.warn(
                `Could not restore ${group.dataInterface} in ${group.containerName}: ${result.stderr.trim()}. `
                + 'The armed watchdog will retry.');
        }
    }

    /**
     * The shell used both by the watchdog and by healing, so the two cannot drift apart.
     *
     * @param {string} iface - The interface to restore.
     * @returns {string} A shell command.
     */
    private _restoreScript(iface: string): string {
        const up = `ip link set dev ${iface} up`;

        if (this._gateway === undefined) {
            return up;
        }

        // The route may already be back, so a failure here is not worth failing the command over.
        return `${up}; ip route replace default via ${this._gateway} dev ${iface} || true`;
    }
}
