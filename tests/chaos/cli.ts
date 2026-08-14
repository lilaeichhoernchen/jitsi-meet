import fs from 'fs';
import path from 'path';

import { config } from './config';
import { ALL_FAULT_TYPES } from './faults/registry';
import { initLogFile, logger } from './logger';
import { outputDir } from './paths';
import { renderSummary, writeReport } from './report/writer';
import { IRunOptions, runChaos } from './runner';
import { SCENARIOS } from './scenarios';
import { IChaosReport } from './types';
import { errorMessage } from './util';

const log = logger.child('cli');

/** Exit codes, so a caller can tell a failed objective from a harness that could not run. */
const EXIT = {
    /** The harness itself could not run: bad arguments, no Docker, a scenario that aborted. */
    error: 2,

    /** At least one error-severity objective was missed. */
    failure: 1,
    ok: 0
};

const USAGE = `
Usage: npm run chaos -- [options]

Establishes conferences of several sizes against a Jitsi deployment, injects faults on a
seed-reproducible schedule, decides whether each participant still has usable audio and video, and
attributes every interruption to a component.

Options:
  --tiers <list>            Participant counts to run, comma separated.
                            Available: ${SCENARIOS.map(s => s.participants).join(', ')}.
                            Default: ${config.tiers.join(',')}.
                            The 25 participant tier is excluded by default because it needs roughly
                            10 cores and 13GB; run it explicitly on a machine that can take it.
  --seed <n>                Seed for the fault schedule. The same seed and tiers reproduce the same
                            schedule. Default: ${config.seed}.
  --faults <list>           Restrict injection to these fault types, comma separated.
                            Available: ${ALL_FAULT_TYPES.join(', ')}.
  --duration-scale <f>      Multiply every phase duration by this factor. Use below 1 for a quick
                            smoke run that still covers every fault type. Default: 1.
  --replay <report.json>    Take the seed and tiers from a previous report, reproducing its schedule.
  --dry-run                 Print the schedule each tier would run and write a report, without
                            starting a single container. Needs no Docker.
  --output <dir>            Where to write artifacts. Default: ${config.outputDir}.
  --keep-infra              Leave the containers running afterwards, for debugging.
  --debug                   Verbose logging, including every docker command.
  -h, --help                Show this help.

Environment variables are documented in tests/chaos/env.example and are overridden by these flags.

Exit codes: ${EXIT.ok} all objectives met, ${EXIT.failure} an objective was missed, ${EXIT.error} the harness could not run.
`;

/**
 * Reads the value that follows a flag.
 *
 * @param {readonly string[]} argv - The arguments.
 * @param {number} index - Index of the flag itself.
 * @returns {string} The value.
 */
function valueAfter(argv: readonly string[], index: number): string {
    const value = argv[index + 1];

    if (value === undefined || value.startsWith('--')) {
        throw new Error(`${argv[index]} needs a value`);
    }

    return value;
}

/**
 * Parses a comma-separated list.
 *
 * @param {string} value - The raw value.
 * @returns {string[]} The items, trimmed and non-empty.
 */
function commaList(value: string): string[] {
    return value.split(',').map(item => item.trim()).filter(Boolean);
}

/**
 * Applies `--replay`, taking the seed and tiers from a previous report.
 *
 * Replay works by reproducing the *inputs* rather than by replaying a recorded schedule: the seed and
 * the tier list fully determine what the scheduler produces, so a report is a complete recipe for the
 * run that produced it.
 *
 * @param {string} reportPath - Path to a previous report.json.
 * @param {IRunOptions} options - Options to update in place.
 * @returns {void}
 */
function applyReplay(reportPath: string, options: IRunOptions): void {
    const raw = fs.readFileSync(reportPath, 'utf8');
    const previous = JSON.parse(raw) as Partial<IChaosReport>;

    if (typeof previous.seed !== 'number' || !Array.isArray(previous.scenarios)) {
        throw new Error(`${reportPath} does not look like a chaos report (no seed or scenarios)`);
    }

    options.seed = previous.seed;
    options.tiers = previous.scenarios.map(scenario => String(scenario.config.participants));

    log.info(`Replaying seed ${options.seed} with tiers ${options.tiers.join(',')} from ${reportPath}`);
}

/**
 * Parses the command line, mutating the shared configuration where a flag overrides it.
 *
 * Flags override environment variables, and the resolved configuration is what gets pushed into every
 * `docker compose` invocation, so the containers can never disagree with what the harness believes.
 *
 * @param {readonly string[]} argv - Arguments, excluding the node executable and script.
 * @returns {IRunOptions | null} The options, or null when help was requested.
 */
function parseArgs(argv: readonly string[]): IRunOptions | null {
    const options: IRunOptions = {
        dryRun: false,
        durationScale: 1,
        seed: config.seed,
        tiers: config.tiers
    };
    let replayPath: string | undefined;

    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];

        switch (arg) {
        case '-h':
        case '--help':
            return null;
        case '--debug':
            config.debug = true;
            break;
        case '--dry-run':
            options.dryRun = true;
            break;
        case '--duration-scale': {
            const factor = Number.parseFloat(valueAfter(argv, i++));

            if (!Number.isFinite(factor) || factor <= 0) {
                throw new Error('--duration-scale must be a positive number');
            }
            options.durationScale = factor;
            break;
        }
        case '--faults': {
            const requested = commaList(valueAfter(argv, i++));
            const known: readonly string[] = ALL_FAULT_TYPES;
            const unknown = requested.filter(type => !known.includes(type));

            if (unknown.length > 0) {
                throw new Error(
                    `Unknown fault type(s): ${unknown.join(', ')}. Available: ${ALL_FAULT_TYPES.join(', ')}.`);
            }
            config.faults.only = requested;
            break;
        }
        case '--keep-infra':
            config.sut.keepAlive = true;
            break;
        case '--output':
            config.outputDir = valueAfter(argv, i++);
            break;
        case '--replay':
            replayPath = valueAfter(argv, i++);
            break;
        case '--seed': {
            const seed = Number.parseInt(valueAfter(argv, i++), 10);

            if (!Number.isInteger(seed)) {
                throw new Error('--seed must be an integer');
            }
            options.seed = seed;
            break;
        }
        case '--tiers':
            options.tiers = commaList(valueAfter(argv, i++));
            break;
        default:
            throw new Error(`Unknown option "${arg}". Run with --help for usage.`);
        }
    }

    // Applied last so an explicit --seed or --tiers alongside --replay is not silently ignored: the
    // report wins, because that is what "replay" means.
    if (replayPath !== undefined) {
        applyReplay(replayPath, options);
    }

    if (options.tiers.length === 0) {
        throw new Error('No tiers selected. Pass --tiers, for example --tiers 2,3,10.');
    }

    return options;
}

/**
 * Runs the harness and reports the outcome.
 *
 * @returns {Promise<number>} The process exit code.
 */
async function main(): Promise<number> {
    let options: IRunOptions | null;

    try {
        options = parseArgs(process.argv.slice(2));
    } catch (error) {
        console.error(`${errorMessage(error)}\n${USAGE}`);

        return EXIT.error;
    }

    if (options === null) {
        console.log(USAGE);

        return EXIT.ok;
    }

    // The output directory can be changed by --output, so the log file is opened only once the
    // arguments are known.
    const directory = outputDir();

    fs.mkdirSync(directory, { recursive: true });
    initLogFile(path.join(directory, 'chaos.log'));

    log.info(
        `Tiers ${options.tiers.join(',')} | seed ${options.seed} | `
        + `duration scale ${options.durationScale} | ${config.sut.mode} SUT at ${config.sut.baseUrl}`);

    let report: IChaosReport;

    try {
        report = await runChaos(options);
    } catch (error) {
        log.error(errorMessage(error));

        return EXIT.error;
    }

    writeReport(report);
    console.log(renderSummary(report));

    if (report.outcome === 'error') {
        return EXIT.error;
    }

    return report.outcome === 'fail' ? EXIT.failure : EXIT.ok;
}

main().then(
    code => {
        process.exitCode = code;
    },
    error => {
        console.error(`The chaos harness crashed: ${errorMessage(error)}`);
        process.exitCode = EXIT.error;
    });
