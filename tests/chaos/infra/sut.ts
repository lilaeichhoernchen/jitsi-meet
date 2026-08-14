import fs from 'fs';
import path from 'path';

import { config } from '../config';
import { httpGet, httpGetJson } from '../http';
import { logger } from '../logger';
import { errorMessage, waitUntil } from '../util';

import { compose, containerLogs, httpProbeInContainer, imageDigest, restartContainer } from './docker';

const log = logger.child('sut');

/** The SUT services the harness knows how to manage. */
const SERVICES = [ 'prosody', 'jicofo', 'jvb', 'web' ] as const;

type Service = typeof SERVICES[number];

/** How long to allow for pulling images, which is unrelated to how long startup should take. */
const PULL_TIMEOUT_MS = 900_000;

/**
 * Port Jicofo serves its health endpoint on, inside its container. Not published to the host: Jicofo
 * binds it to loopback, so it is only reachable from within its own network namespace.
 */
const JICOFO_HEALTH_PORT = 8888;

/**
 * Subset of the JVB `/colibri/stats` payload the diagnostics use.
 *
 * The endpoint returns far more than this; only fields that are stable across releases and useful
 * for attributing an outage are typed. Everything is optional because an external SUT may not
 * expose the endpoint at all.
 */
export interface IJvbStats {
    conferences?: number;
    endpoints_sending_audio?: number;
    endpoints_sending_video?: number;
    packet_rate_download?: number;
    packet_rate_upload?: number;
    participants?: number;
    total_ice_failed?: number;
    total_ice_succeeded?: number;
}

/**
 * The Jitsi deployment under test.
 *
 * In `managed` mode the harness owns the deployment's lifecycle and can therefore restart the
 * bridge and manipulate its network. In `external` mode it only observes: faults that need
 * container access are reported as skipped, never as passing.
 */
export class Sut {
    private readonly _managed: boolean;

    /**
     * Creates the SUT handle for the configured mode.
     */
    constructor() {
        this._managed = config.sut.mode === 'managed';
    }

    /**
     * Whether faults that require container access can be injected.
     *
     * @returns {boolean} True for a harness-managed deployment.
     */
    get supportsServerFaults(): boolean {
        return this._managed;
    }

    /**
     * Returns the container name of a SUT service.
     *
     * The compose file pins `container_name`, so this needs no lookup and stays valid even while a
     * service is stopped — which matters because the JVB restart fault addresses it by name.
     *
     * @param {Service} service - The service.
     * @returns {string} The container name.
     */
    containerName(service: Service): string {
        return `${config.docker.project}-${service}`;
    }

    /**
     * Brings the deployment up and waits until it can host a conference.
     *
     * @returns {Promise<void>}
     */
    async start(): Promise<void> {
        if (!this._managed) {
            log.info(`Using external SUT at ${config.sut.baseUrl}; server-side faults will be skipped`);
            await this._probeExternal();

            return;
        }

        log.info(`Pulling SUT images (jitsi/*:${config.docker.jitsiTag})`);
        await compose([ 'pull', '--quiet', ...SERVICES ], PULL_TIMEOUT_MS);

        log.info('Starting SUT');
        await compose([ 'up', '-d', ...SERVICES ]);
        await this.waitForReady();
        log.info('SUT is ready');
    }

    /**
     * Tears the deployment down, including its volumes and network.
     *
     * Honours CHAOS_KEEP_INFRA so a failing run can be inspected. Never throws: teardown problems
     * must not mask the result of the run.
     *
     * @returns {Promise<void>}
     */
    async stop(): Promise<void> {
        if (config.sut.keepAlive) {
            log.info(`CHAOS_KEEP_INFRA is set; leaving project "${config.docker.project}" running`);

            return;
        }

        try {
            log.info('Tearing down containers');
            await compose([ 'down', '--volumes', '--remove-orphans', '--timeout', '10' ]);
        } catch (error) {
            log.warn(`Teardown failed, containers may be left behind: ${errorMessage(error)}`);
        }
    }

    /**
     * Waits until every SUT component reports itself healthy.
     *
     * Readiness is gated from the host over the published ports rather than with compose health
     * checks, so that the logic lives in typed code and can report precisely which component is
     * holding things up.
     *
     * @returns {Promise<void>}
     */
    async waitForReady(): Promise<void> {
        const deadline = config.sut.readyTimeoutMs;

        // Prosody first: the other two register with it, so a failure here explains the rest.
        await waitUntil(async () => (await httpGet(`${this._prosodyUrl()}/http-bind`)).status > 0, {
            message: 'Prosody did not accept HTTP connections',
            timeoutMs: deadline
        });

        await waitUntil(() => this.jicofoHealthy(), {
            // Each probe starts a short-lived container, so this polls far less often than the default.
            intervalMs: 3_000,
            message: 'Jicofo did not become healthy',
            timeoutMs: deadline
        });

        await waitUntil(() => this.jvbHealthy(), {
            message: 'The JVB did not become healthy',
            timeoutMs: deadline
        });

        await waitUntil(async () => (await httpGet(`https://127.0.0.1:${config.ports.webHttps}/`)).status === 200, {
            message: 'The web container did not serve the application',
            timeoutMs: deadline
        });
    }

    /**
     * Restarts the bridge container.
     *
     * @returns {Promise<void>}
     */
    async restartBridge(): Promise<void> {
        log.info('Restarting the bridge');
        await restartContainer(this.containerName('jvb'));
    }

    /**
     * Waits for the bridge to report healthy.
     *
     * @param {number} timeoutMs - How long to wait.
     * @returns {Promise<void>}
     */
    async waitForBridgeHealthy(timeoutMs: number): Promise<void> {
        await waitUntil(() => this.jvbHealthy(), {
            message: 'The bridge did not report healthy',
            timeoutMs
        });
    }

    /**
     * Checks the bridge's health endpoint.
     *
     * @returns {Promise<boolean>} True when the bridge reports itself healthy.
     */
    async jvbHealthy(): Promise<boolean> {
        if (!this._managed) {
            return true;
        }

        try {
            return (await httpGet(`http://127.0.0.1:${config.ports.jvbHttp}/about/health`, 3_000)).status === 200;
        } catch {
            return false;
        }
    }

    /**
     * Checks Jicofo's health endpoint.
     *
     * Probed from inside Jicofo's own network namespace, because it binds the endpoint to loopback —
     * that is how upstream docker-jitsi-meet checks it, and it means no published host port could reach
     * it.
     *
     * @returns {Promise<boolean>} True when Jicofo reports itself healthy.
     */
    async jicofoHealthy(): Promise<boolean> {
        if (!this._managed) {
            return true;
        }

        try {
            return await httpProbeInContainer(
                this.containerName('jicofo'),
                `http://127.0.0.1:${JICOFO_HEALTH_PORT}/about/health`);
        } catch {
            return false;
        }
    }

    /**
     * Reads the bridge's Colibri statistics.
     *
     * Attached to diagnoses as server-side corroboration: a client that reports no inbound media
     * while the bridge reports zero participants points at signalling, whereas a bridge that sees
     * the participants points at the media path.
     *
     * @returns {Promise<IJvbStats | undefined>} The statistics, or undefined when unavailable.
     */
    async jvbStats(): Promise<IJvbStats | undefined> {
        if (!this._managed) {
            return undefined;
        }

        try {
            return await httpGetJson<IJvbStats>(`http://127.0.0.1:${config.ports.jvbHttp}/colibri/stats`, 3_000);
        } catch {
            return undefined;
        }
    }

    /**
     * Resolves the digest of every image the deployment runs.
     *
     * @returns {Promise<Record<string, string>>} A map of service name to digest or image id.
     */
    async images(): Promise<Record<string, string>> {
        if (!this._managed) {
            return {};
        }

        const entries = await Promise.all(SERVICES.map(async service => {
            const digest = await imageDigest(`jitsi/${service}:${config.docker.jitsiTag}`);

            return [ service, digest ?? 'unknown' ] as const;
        }));

        return Object.fromEntries(entries);
    }

    /**
     * Writes each service's container log to the output directory.
     *
     * @param {string} directory - Where to write the logs.
     * @returns {Promise<void>}
     */
    async collectLogs(directory: string): Promise<void> {
        if (!this._managed) {
            return;
        }

        fs.mkdirSync(directory, { recursive: true });

        await Promise.all(SERVICES.map(async service => {
            try {
                const text = await containerLogs(this.containerName(service));

                fs.writeFileSync(path.join(directory, `sut-${service}.log`), text);
            } catch (error) {
                log.warn(`Could not collect ${service} logs: ${errorMessage(error)}`);
            }
        }));
    }

    /**
     * Searches a service's log for lines matching a pattern.
     *
     * Used by the diagnostic rules to corroborate a client-side observation with what the server
     * said at the same moment.
     *
     * @param {Service} service - The service whose log to search.
     * @param {RegExp} pattern - The pattern to match against each line.
     * @param {number} limit - Maximum number of matching lines to return.
     * @returns {Promise<string[]>} The matching lines, most recent last.
     */
    async grepLogs(service: Service, pattern: RegExp, limit = 5): Promise<string[]> {
        if (!this._managed) {
            return [];
        }

        try {
            const text = await containerLogs(this.containerName(service));
            const matches = text.split('\n').filter(line => pattern.test(line));

            return matches.slice(-limit);
        } catch {
            return [];
        }
    }

    /**
     * Warns when an external deployment is not reachable from the host.
     *
     * This is only a hint: the browsers run inside containers and may reach a URL the host cannot,
     * so an unreachable base URL is not treated as fatal.
     *
     * @returns {Promise<void>}
     */
    private async _probeExternal(): Promise<void> {
        try {
            const response = await httpGet(config.sut.baseUrl, 10_000);

            if (response.status < 200 || response.status >= 400) {
                log.warn(`${config.sut.baseUrl} returned HTTP ${response.status} from this host`);
            }
        } catch (error) {
            log.warn(
                `${config.sut.baseUrl} is not reachable from this host (${errorMessage(error)}). `
                + 'Continuing, since the browsers run inside containers and may still reach it.');
        }
    }

    /**
     * Returns the host-side base URL of Prosody's HTTP interface.
     *
     * @returns {string} The URL.
     */
    private _prosodyUrl(): string {
        return `http://127.0.0.1:${config.ports.prosodyHttp}`;
    }
}
