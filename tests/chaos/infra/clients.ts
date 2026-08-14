import fs from 'fs';
import path from 'path';

import { config } from '../config';
import { httpGetJson } from '../http';
import { logger } from '../logger';
import { errorMessage, waitUntil } from '../util';

import { compose, composePort, containerLogs } from './docker';
import { EXTERNAL_ROUTE_PROBE, MANAGED_BRIDGE_IP, resolveInterface } from './netem';

const log = logger.child('clients');

/** How long to allow for pulling the browser image, which is unrelated to how long a command takes. */
const PULL_TIMEOUT_MS = 900_000;

/** How long to allow for creating the containers of one scenario. */
const START_TIMEOUT_MS = 300_000;

/**
 * One browser container, hosting up to `CHAOS_CLIENTS_PER_CONTAINER` participants.
 *
 * A group is the unit that network faults act on, because `tc` and `ip link` operate on a network
 * namespace and all sessions in a container share one.
 */
export interface IClientGroup {
    /** Container name, used to inject faults through `docker exec`. */
    containerName: string;

    /** The interface that carries traffic towards the deployment, as discovered from the routing table. */
    dataInterface: string;

    /** The host port the container's WebDriver endpoint is published on. */
    hostPort: number;

    /** One-based index, matching the compose replica number. */
    index: number;
}

/** Shape of the Selenium `/status` response the readiness check inspects. */
interface ISeleniumStatus {
    value?: {
        ready?: boolean;
    };
}

/**
 * The fleet of browser containers.
 *
 * Each scenario recreates the fleet so that no browser state carries over between scenarios, which
 * keeps a failure attributable to the scenario that produced it.
 */
export class ClientFleet {
    private _groups: IClientGroup[] = [];

    /**
     * The current groups, in index order.
     *
     * @returns {readonly IClientGroup[]} The groups.
     */
    get groups(): readonly IClientGroup[] {
        return this._groups;
    }

    /**
     * Returns the group with the given one-based index.
     *
     * @param {number} index - The group index.
     * @returns {IClientGroup} The group.
     */
    group(index: number): IClientGroup {
        const found = this._groups.find(g => g.index === index);

        if (!found) {
            throw new Error(`No client group with index ${index}`);
        }

        return found;
    }

    /**
     * Pulls the browser image.
     *
     * Done once up front rather than implicitly on the first `up`, because the Selenium images are well
     * over a gigabyte and a cold pull would otherwise run into the ordinary docker command timeout and
     * abort the first scenario.
     *
     * @returns {Promise<void>}
     */
    async prepare(): Promise<void> {
        log.info(`Pulling browser image ${config.docker.clientImage}`);
        await compose([ 'pull', '--quiet', 'client' ], PULL_TIMEOUT_MS);
    }

    /**
     * Recreates the fleet with the requested number of containers and waits until each is ready.
     *
     * @param {number} count - How many containers to run.
     * @returns {Promise<void>}
     */
    async recreate(count: number): Promise<void> {
        if (count < 1) {
            throw new Error(`A scenario needs at least one browser container, got ${count}`);
        }

        log.info(`Starting ${count} browser container(s), ${config.participants.perContainer} session(s) each`);

        // --force-recreate guarantees fresh browsers even when the previous scenario used the same
        // number of containers.
        await compose([ 'up', '-d', '--force-recreate', '--scale', `client=${count}`, 'client' ], START_TIMEOUT_MS);

        this._groups = await this._discover(count);

        await Promise.all(this._groups.map(group => waitUntil(
            async () => {
                const status = await httpGetJson<ISeleniumStatus>(`http://127.0.0.1:${group.hostPort}/status`, 3_000);

                return status?.value?.ready === true;
            },
            {
                message: `Browser container ${group.containerName} did not become ready`,
                timeoutMs: 120_000
            })));

        for (const group of this._groups) {
            log.info(
                `Group ${group.index}: ${group.containerName} on port ${group.hostPort}, `
                + `data interface ${group.dataInterface}`);
        }
    }

    /**
     * Writes each container's log to the output directory.
     *
     * @param {string} directory - Where to write the logs.
     * @returns {Promise<void>}
     */
    async collectLogs(directory: string): Promise<void> {
        fs.mkdirSync(directory, { recursive: true });

        await Promise.all(this._groups.map(async group => {
            try {
                const text = await containerLogs(group.containerName);

                fs.writeFileSync(path.join(directory, `client-${group.index}.log`), text);
            } catch (error) {
                log.warn(`Could not collect logs for ${group.containerName}: ${errorMessage(error)}`);
            }
        }));
    }

    /**
     * Resolves the container name, published port and data interface of every replica.
     *
     * @param {number} count - The expected number of replicas.
     * @returns {Promise<IClientGroup[]>} The discovered groups, in index order.
     */
    private async _discover(count: number): Promise<IClientGroup[]> {
        // `compose ps` output is the authority on which containers exist. Sorting by name gives a
        // stable mapping from replica number to container, matching `--index` in `compose port`.
        const names = (await compose([ 'ps', '--format', '{{.Name}}', 'client' ]))
            .split('\n')
            .map(s => s.trim())
            .filter(Boolean)
            .sort();

        if (names.length !== count) {
            throw new Error(`Expected ${count} browser containers, found ${names.length}: ${names.join(', ')}`);
        }

        const groups: IClientGroup[] = [];

        for (let i = 0; i < count; i++) {
            const index = i + 1;

            groups.push({
                containerName: names[i],
                dataInterface: await this._resolveDataInterface(names[i]),

                // `compose port --index` is ordered the same way as the sorted names above.
                hostPort: await composePort('client', index, 4444),
                index
            });
        }

        return groups;
    }

    /**
     * Discovers which interface in a container's namespace carries traffic towards the deployment.
     *
     * @param {string} container - The container name.
     * @returns {Promise<string>} The interface name.
     */
    private _resolveDataInterface(container: string): Promise<string> {
        return resolveInterface(
            container,
            config.sut.mode === 'managed' ? MANAGED_BRIDGE_IP : EXTERNAL_ROUTE_PROBE);
    }
}
