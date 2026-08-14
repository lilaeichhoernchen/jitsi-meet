import os from 'os';
import path from 'path';

/**
 * Reads an environment variable as a trimmed string, treating the empty string as unset.
 *
 * @param {string} name - The variable name.
 * @returns {string | undefined} The value, or undefined when unset or empty.
 */
function str(name: string): string | undefined {
    const value = process.env[name]?.trim();

    return value === '' ? undefined : value;
}

/**
 * Reads an environment variable as an integer.
 *
 * @param {string} name - The variable name.
 * @param {number} fallback - The value to use when unset or unparseable.
 * @returns {number} The parsed value.
 */
function int(name: string, fallback: number): number {
    const raw = str(name);

    if (raw === undefined) {
        return fallback;
    }

    const parsed = Number.parseInt(raw, 10);

    if (Number.isNaN(parsed)) {
        throw new Error(`${name} must be an integer, got "${raw}"`);
    }

    return parsed;
}

/**
 * Reads an environment variable as a boolean. Accepts "true"/"1" and "false"/"0".
 *
 * @param {string} name - The variable name.
 * @param {boolean} fallback - The value to use when unset.
 * @returns {boolean} The parsed value.
 */
function bool(name: string, fallback: boolean): boolean {
    const raw = str(name)?.toLowerCase();

    if (raw === undefined) {
        return fallback;
    }

    return raw === 'true' || raw === '1';
}

/**
 * Global configuration for the chaos harness, loaded from environment variables.
 *
 * Follows the same pattern as tests/helpers/TestsConfig.ts: a single frozen object built from
 * `process.env` so that every module reads configuration the same way, and so a run's inputs can
 * be recorded verbatim in the report. CLI flags in cli.ts override individual fields.
 */
export const config = {
    /** Host names of the SUT services. Only meaningful when `sut.mode` is 'managed'. */
    services: {
        jicofo: 'jicofo',
        jvb: 'jvb',
        prosody: 'prosody',
        web: 'web'
    },

    /** Docker-level settings for the bundled system under test and the browser fleet. */
    docker: {
        /**
         * Image used for the browser containers. Used unmodified: it only has to expose a WebDriver
         * endpoint on port 4444, because faults are applied from a sidecar that joins the
         * container's network namespace rather than by running tools inside it.
         */
        clientImage: str('CHAOS_CLIENT_IMAGE') ?? 'selenium/standalone-chromium:latest',

        /**
         * Image containing `ip`, `tc` and `iptables`, built from `docker/Dockerfile.netadmin` and run
         * as a short-lived sidecar in the target's network namespace to apply network faults.
         */
        netadminImage: str('CHAOS_NETADMIN_IMAGE') ?? 'jitsi-chaos-netadmin:local',

        /**
         * Tag for the jitsi/* images of the bundled SUT. Defaults to the floating `stable` tag so
         * the suite works out of the box; CI should pin an explicit `stable-NNNN` tag. The
         * resolved image digests are recorded in the report either way.
         */
        jitsiTag: str('CHAOS_JITSI_TAG') ?? 'stable',

        /** Compose project name, which also prefixes every container name. */
        project: str('CHAOS_DOCKER_PROJECT') ?? 'jitsi-chaos',

        /** Timeout for a single docker CLI invocation. */
        timeoutMs: int('CHAOS_DOCKER_TIMEOUT_MS', 120_000)
    },

    /** Whether to log verbosely, including every docker command that is run. */
    debug: bool('CHAOS_DEBUG', false),

    /** Fault injection settings. */
    faults: {
        /**
         * Restricts scheduling to these fault types. Empty means "every type the scenario
         * allows". Set from `CHAOS_FAULTS` or `--faults`.
         */
        only: (str('CHAOS_FAULTS') ?? '').split(',').map(s => s.trim()).filter(Boolean),

        /** Upper bound on concurrently active faults, so failures stay attributable. */
        maxConcurrent: int('CHAOS_MAX_CONCURRENT_FAULTS', 2)
    },

    /** Directory for the report, browser logs and SUT logs. */
    outputDir: str('CHAOS_OUTPUT_DIR') ?? path.join('test-results', 'chaos'),

    /**
     * Host ports the managed SUT publishes on 127.0.0.1. The harness uses them to gate readiness
     * and to read server-side diagnostics; they are pushed into the environment of every `docker
     * compose` invocation so the compose files and the harness can never disagree.
     */
    ports: {
        jvbHttp: int('CHAOS_JVB_HTTP_PORT', 8080),
        prosodyHttp: int('CHAOS_PROSODY_HTTP_PORT', 5280),
        webHttps: int('CHAOS_WEB_HTTPS_PORT', 8443)
    },

    /** Participant behaviour and timing. */
    participants: {
        /**
         * How many WebDriver sessions to host per browser container. Faults that operate on a
         * network namespace (netem, NIC down) therefore affect a group of this many participants,
         * which the report always states explicitly.
         */
        perContainer: int('CHAOS_CLIENTS_PER_CONTAINER', 5),

        /** Whether to run the browsers headless. */
        headless: bool('CHAOS_HEADLESS', true),

        /** How long a participant may take to join the MUC and connect ICE. */
        joinTimeoutMs: int('CHAOS_JOIN_TIMEOUT_MS', 45_000),

        /** How many participants to start at once, to avoid a thundering herd on join. */
        joinBatchSize: int('CHAOS_JOIN_BATCH_SIZE', 4),

        /** Video height requested by sending participants. Low by default to bound encoder cost. */
        videoHeight: int('CHAOS_VIDEO_HEIGHT', 180)
    },

    /** Skip the host resource preflight check. Set when you knowingly oversubscribe the host. */
    skipPreflight: bool('CHAOS_SKIP_PREFLIGHT', false),

    /** Statistics sampling. */
    sampling: {
        /** How often the harness pulls buffered samples out of each browser. */
        drainIntervalMs: int('CHAOS_DRAIN_INTERVAL_MS', 4_000),

        /** How often the in-page collector records a sample. */
        intervalMs: int('CHAOS_SAMPLE_INTERVAL_MS', 1_000),

        /** Cap on samples buffered in a page, so a long control-channel outage cannot leak memory. */
        maxBufferedSamples: int('CHAOS_MAX_BUFFERED_SAMPLES', 600)
    },

    /** The seed for the fault schedule. Recorded in the report; replay with `--seed`. */
    seed: int('CHAOS_SEED', 1),

    /** System under test. */
    sut: {
        /**
         * Base URL the browsers join. For the managed SUT this is the in-network address of the
         * `web` container, which is why it is not a localhost URL.
         */
        baseUrl: str('CHAOS_BASE_URL') ?? 'https://web/',

        /** Keep the containers running after the run, for debugging. */
        keepAlive: bool('CHAOS_KEEP_INFRA', false),

        /**
         * 'managed' brings up docker/docker-compose.sut.yml and can inject server-side faults.
         * 'external' targets an existing deployment; faults that need container access are
         * recorded as skipped rather than silently passing.
         */
        mode: (str('CHAOS_SUT') ?? 'managed') as 'external' | 'managed',

        /** How long to wait for the SUT to report healthy before giving up. */
        readyTimeoutMs: int('CHAOS_SUT_READY_TIMEOUT_MS', 180_000)
    },

    /** Prefix for generated room names, so runs against a shared deployment do not collide. */
    roomPrefix: str('CHAOS_ROOM_PREFIX') ?? 'chaos',

    /** Comma-separated participant counts to run, for example "2,3,10". */
    tiers: (str('CHAOS_TIERS') ?? '2,3,10').split(',').map(s => s.trim()).filter(Boolean)
};

/** Facts about the host, used by the preflight check and recorded in the report. */
export const host = {
    cpuCount: os.cpus().length,
    nodeVersion: process.version,
    platform: `${os.type()} ${os.release()}`,
    totalMemoryMb: Math.round(os.totalmem() / (1024 * 1024))
};
