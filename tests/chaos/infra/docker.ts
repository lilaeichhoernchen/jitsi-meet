import { execFile } from 'child_process';
import path from 'path';

import { config } from '../config';
import { logger } from '../logger';
import { dockerDir } from '../paths';

const log = logger.child('docker');

/** Result of running a command. Non-zero exits are returned, not thrown. */
export interface IExecResult {
    code: number;
    stderr: string;
    stdout: string;
}

/**
 * Runs a command and captures its output.
 *
 * Resolves for any exit code so that callers can decide what a failure means — probing for the
 * absence of something is a normal operation here. Rejects only when the command could not be run
 * at all, or when it exceeded its timeout.
 *
 * @param {string} file - The executable.
 * @param {string[]} args - Arguments, passed as an argv array so no shell quoting is involved.
 * @param {number} timeoutMs - Timeout, defaulting to the configured docker timeout.
 * @returns {Promise<IExecResult>} The captured result.
 */
function run(file: string, args: string[], timeoutMs?: number, env?: NodeJS.ProcessEnv): Promise<IExecResult> {
    if (config.debug) {
        log.debug(`$ ${file} ${args.join(' ')}`);
    }

    return new Promise((resolve, reject) => {
        execFile(file, args, {
            encoding: 'utf8',
            env,
            maxBuffer: 32 * 1024 * 1024,
            timeout: timeoutMs ?? config.docker.timeoutMs
        }, (error, stdout, stderr) => {
            const err = error as (NodeJS.ErrnoException & { killed?: boolean; }) | null;

            if (err && typeof err.code === 'string') {
                reject(new Error(`Could not run "${file}": ${err.code}. Is Docker installed and on PATH?`));

                return;
            }

            if (err?.killed) {
                reject(new Error(`"${file} ${args.join(' ')}" timed out after ${timeoutMs ?? config.docker.timeoutMs}ms`));

                return;
            }

            resolve({
                code: typeof err?.code === 'number' ? err.code : 0,
                stderr: stderr.toString(),
                stdout: stdout.toString()
            });
        });
    });
}

/**
 * Runs a docker command and throws when it fails.
 *
 * @param {string[]} args - Arguments to the docker CLI.
 * @param {number} timeoutMs - Optional timeout override.
 * @returns {Promise<string>} Trimmed stdout.
 */
export async function docker(args: string[], timeoutMs?: number): Promise<string> {
    const result = await run('docker', args, timeoutMs);

    if (result.code !== 0) {
        throw new Error(`docker ${args.join(' ')} failed (exit ${result.code}): ${result.stderr.trim()}`);
    }

    return result.stdout.trim();
}

/**
 * Runs a docker command and returns the raw result without throwing.
 *
 * @param {string[]} args - Arguments to the docker CLI.
 * @param {number} timeoutMs - Optional timeout override.
 * @returns {Promise<IExecResult>} The result.
 */
export function tryDocker(args: string[], timeoutMs?: number): Promise<IExecResult> {
    return run('docker', args, timeoutMs);
}

/**
 * Returns the docker server version, or undefined when Docker is unavailable.
 *
 * @returns {Promise<string | undefined>} The version string.
 */
export async function dockerServerVersion(): Promise<string | undefined> {
    try {
        const result = await run('docker', [ 'version', '--format', '{{.Server.Version}}' ], 15_000);

        return result.code === 0 ? result.stdout.trim() : undefined;
    } catch {
        return undefined;
    }
}

/**
 * Throws a helpful error when Docker is not usable.
 *
 * @returns {Promise<void>}
 */
export async function assertDockerAvailable(): Promise<void> {
    const version = await dockerServerVersion();

    if (!version) {
        throw new Error(
            'Docker is required by the chaos harness (it hosts both the browsers and the system under '
            + 'test). Install Docker and make sure the daemon is reachable, then retry.');
    }

    const composePlugin = await run('docker', [ 'compose', 'version' ], 15_000);

    if (composePlugin.code !== 0) {
        throw new Error('"docker compose" is required (Compose V2). Install the Docker Compose plugin and retry.');
    }
}

/**
 * Builds the `docker compose` argument prefix.
 *
 * Both compose files are always passed so that the SUT and the browser fleet share one project and
 * one network, even in external SUT mode where no SUT service is started.
 *
 * @returns {string[]} The prefix.
 */
function composePrefix(): string[] {
    return [
        'compose',
        '-p', config.docker.project,
        '-f', path.join(dockerDir, 'docker-compose.sut.yml'),
        '-f', path.join(dockerDir, 'docker-compose.clients.yml')
    ];
}

/**
 * Builds the environment for a `docker compose` invocation.
 *
 * The compose files interpolate these variables. Passing the resolved configuration explicitly
 * means the containers always match what the harness believes it configured, including when a value
 * came from a CLI flag rather than from the environment.
 *
 * @returns {NodeJS.ProcessEnv} The environment to run compose with.
 */
function composeEnv(): NodeJS.ProcessEnv {
    return {
        ...process.env,
        CHAOS_CLIENT_IMAGE: config.docker.clientImage,
        CHAOS_CLIENTS_PER_CONTAINER: String(config.participants.perContainer),
        CHAOS_DOCKER_PROJECT: config.docker.project,
        CHAOS_JITSI_TAG: config.docker.jitsiTag,
        CHAOS_JVB_HTTP_PORT: String(config.ports.jvbHttp),
        CHAOS_PROSODY_HTTP_PORT: String(config.ports.prosodyHttp),
        CHAOS_WEB_HTTPS_PORT: String(config.ports.webHttps)
    };
}

/**
 * Runs a `docker compose` command for the harness project, throwing on failure.
 *
 * @param {string[]} args - Arguments after the compose file selection.
 * @param {number} timeoutMs - Optional timeout override.
 * @returns {Promise<string>} Trimmed stdout.
 */
export async function compose(args: string[], timeoutMs?: number): Promise<string> {
    const result = await run('docker', [ ...composePrefix(), ...args ], timeoutMs, composeEnv());

    if (result.code !== 0) {
        throw new Error(`docker compose ${args.join(' ')} failed (exit ${result.code}): ${result.stderr.trim()}`);
    }

    return result.stdout.trim();
}

/**
 * Resolves the host port a scaled compose service is published on.
 *
 * @param {string} service - The compose service name.
 * @param {number} index - The one-based replica index.
 * @param {number} containerPort - The container port to look up.
 * @returns {Promise<number>} The host port.
 */
export async function composePort(service: string, index: number, containerPort: number): Promise<number> {
    const output = await compose([ 'port', '--index', String(index), service, String(containerPort) ]);
    const port = Number.parseInt(output.trim().split(':').pop() ?? '', 10);

    if (!Number.isInteger(port) || port <= 0) {
        throw new Error(`Could not resolve the published port for ${service} #${index}: "${output}"`);
    }

    return port;
}

/**
 * Performs an HTTP probe from inside another container's network namespace.
 *
 * Needed because Jicofo binds its health endpoint to loopback inside its container, which is how
 * upstream docker-jitsi-meet expects it to be checked and means a published host port can never reach
 * it. Joining the namespace reaches `127.0.0.1` the same way the container itself would.
 *
 * Runs without NET_ADMIN: this only reads, and the capability is reserved for the fault injectors.
 *
 * @param {string} targetContainer - The container whose namespace to join.
 * @param {string} url - The URL to fetch, typically on 127.0.0.1.
 * @param {number} timeoutSeconds - Per-request timeout.
 * @returns {Promise<boolean>} True when the request succeeded.
 */
export async function httpProbeInContainer(
        targetContainer: string,
        url: string,
        timeoutSeconds = 3): Promise<boolean> {
    const result = await tryDocker([
        'run', '--rm',
        '--network', `container:${targetContainer}`,
        config.docker.netadminImage,

        // busybox wget, which the sidecar image already has.
        'wget', '-q', '-T', String(timeoutSeconds), '-O', '/dev/null', url
    ], (timeoutSeconds + 20) * 1_000);

    return result.code === 0;
}

/**
 * Runs a command inside another container's network namespace.
 *
 * This is how every network fault is applied. A throwaway container built from
 * `docker/Dockerfile.netadmin` joins the target's namespace, changes it, and exits; because `tc`
 * qdiscs, `iptables` rules and interface state belong to the namespace rather than to a process, the
 * change outlives the sidecar.
 *
 * The alternative — running the tools inside the target — is not available: `jitsi/jvb` ships no
 * `tc` and the Selenium images ship no `iptables`. Doing it this way also keeps NET_ADMIN confined to
 * a short-lived helper instead of granting it to the browsers and the bridge.
 *
 * @param {string} targetContainer - The container whose namespace to join.
 * @param {string[]} argv - The command to run.
 * @param {object} options - `detach` returns immediately, for self-healing watchdogs.
 * @returns {Promise<IExecResult>} The result.
 */
export function runInNetworkNamespace(
        targetContainer: string,
        argv: string[],
        options: { detach?: boolean; } = {}): Promise<IExecResult> {
    const args = [ 'run', '--rm' ];

    if (options.detach) {
        args.push('-d');
    }

    args.push(
        '--network', `container:${targetContainer}`,
        '--cap-add', 'NET_ADMIN',
        config.docker.netadminImage,
        ...argv);

    return tryDocker(args);
}

/**
 * Runs a command in another container's network namespace and throws when it fails.
 *
 * @param {string} targetContainer - The container whose namespace to join.
 * @param {string[]} argv - The command to run.
 * @returns {Promise<string>} Trimmed stdout.
 */
export async function runInNetworkNamespaceOrThrow(targetContainer: string, argv: string[]): Promise<string> {
    const result = await runInNetworkNamespace(targetContainer, argv);

    if (result.code !== 0) {
        throw new Error(
            `"${argv.join(' ')}" failed in the network namespace of ${targetContainer} `
            + `(exit ${result.code}): ${result.stderr.trim()}`);
    }

    return result.stdout.trim();
}

/**
 * Builds a local image from a Dockerfile in the harness's docker directory.
 *
 * @param {string} dockerfile - File name within tests/chaos/docker.
 * @param {string} tag - Tag to apply.
 * @returns {Promise<void>}
 */
export async function buildImage(dockerfile: string, tag: string): Promise<void> {
    await docker([ 'build', '-t', tag, '-f', path.join(dockerDir, dockerfile), dockerDir ], 600_000);
}

/**
 * Restarts a container.
 *
 * @param {string} container - Container name or id.
 * @param {number} timeoutSeconds - How long to allow for a graceful stop.
 * @returns {Promise<void>}
 */
export async function restartContainer(container: string, timeoutSeconds = 10): Promise<void> {
    await docker([ 'restart', '--time', String(timeoutSeconds), container ]);
}

/**
 * Returns the digest-pinned reference of a local image, falling back to its id.
 *
 * Recorded in the report so that a run against the floating `stable` tag is still attributable to
 * exact image content.
 *
 * @param {string} reference - The image reference, for example `jitsi/jvb:stable`.
 * @returns {Promise<string | undefined>} The digest or image id.
 */
export async function imageDigest(reference: string): Promise<string | undefined> {
    const result = await tryDocker([
        'image', 'inspect', reference,
        '--format', '{{if .RepoDigests}}{{index .RepoDigests 0}}{{else}}{{.Id}}{{end}}'
    ]);

    return result.code === 0 ? result.stdout.trim() : undefined;
}

/**
 * Reads a container's logs.
 *
 * @param {string} container - Container name or id.
 * @param {number} tail - Maximum number of lines to return.
 * @returns {Promise<string>} The combined stdout and stderr of the container.
 */
export async function containerLogs(container: string, tail = 2_000): Promise<string> {
    const result = await tryDocker([ 'logs', '--tail', String(tail), container ]);

    // Container logs are written to both streams; callers want them merged.
    return `${result.stdout}${result.stderr}`;
}
