import { randomUUID } from 'crypto';
import path from 'path';

import { diagnoseRun } from './analysis/diagnose';
import { config, host } from './config';
import { buildSchedule } from './faults/scheduler';
import { ClientFleet } from './infra/clients';
import { assertDockerAvailable, dockerServerVersion, imageDigest } from './infra/docker';
import { NetemController } from './infra/netem';
import { Sut } from './infra/sut';
import { logger } from './logger';
import { outputDir } from './paths';
import {
    ScenarioRunner,
    containerCount,
    emptyPhases,
    emptyServerEvidence,
    participantNames
} from './scenarioRunner';
import { scaleDurations, scenariosFor } from './scenarios';
import { summariseSlos } from './slo';
import { IChaosReport, IEnvironmentInfo, IScenarioConfig, IScenarioReport, Outcome } from './types';
import { formatMs } from './util';

const log = logger.child('run');

/**
 * Estimated per-participant cost, used by the preflight check.
 *
 * A headless Chromium with a fake capture device and one or two encodes sits around 400MB and a third
 * of a core. The check exists because an oversubscribed host fails in ways that look exactly like
 * deployment faults, which is the worst possible outcome for a diagnostic tool.
 */
const COST_PER_PARTICIPANT = {
    cpuCores: 0.3,
    memoryMb: 450
};

/** Fixed overhead of the deployment containers and the harness itself. */
const BASE_COST = {
    cpuCores: 2,
    memoryMb: 1_800
};

/** How the run was invoked. */
export interface IRunOptions {
    /** Plan the run and write a report without starting any container. */
    dryRun: boolean;

    /** Multiplier applied to every scenario phase duration. */
    durationScale: number;

    /** The seed for the fault schedule. */
    seed: number;

    /** Participant counts to run. */
    tiers: readonly string[];
}

/**
 * Refuses to start a run this host cannot support.
 *
 * @param {readonly IScenarioConfig[]} scenarios - The scenarios about to run.
 * @returns {void}
 */
function preflight(scenarios: readonly IScenarioConfig[]): void {
    const largest = Math.max(...scenarios.map(scenario => scenario.participants));
    const memoryMb = BASE_COST.memoryMb + (largest * COST_PER_PARTICIPANT.memoryMb);
    const cpuCores = BASE_COST.cpuCores + (largest * COST_PER_PARTICIPANT.cpuCores);

    log.info(
        `Largest tier is ${largest} participants, needing roughly ${Math.ceil(memoryMb / 1_024)}GB and `
        + `${cpuCores.toFixed(1)} cores. This host has ${Math.floor(host.totalMemoryMb / 1_024)}GB and `
        + `${host.cpuCount} cores.`);

    if (config.skipPreflight) {
        return;
    }

    if (host.totalMemoryMb < memoryMb) {
        throw new Error(
            `The ${largest} participant tier needs about ${Math.ceil(memoryMb / 1_024)}GB of memory and this `
            + `host has ${Math.floor(host.totalMemoryMb / 1_024)}GB. Browsers starved of memory fail in ways `
            + 'that look like deployment faults, which would make the results misleading. Run a smaller tier, '
            + 'or set CHAOS_SKIP_PREFLIGHT=true to proceed anyway.');
    }

    if (host.cpuCount < cpuCores) {
        log.warn(
            `This host has ${host.cpuCount} cores and the ${largest} participant tier wants about `
            + `${cpuCores.toFixed(1)}. Expect encoder starvation to show up as video findings that belong to `
            + 'the test host rather than to the deployment.');
    }
}

/**
 * Reduces the scenario outcomes to a single verdict.
 *
 * @param {readonly IScenarioReport[]} reports - The scenario reports.
 * @returns {Outcome} The run's outcome.
 */
function overallOutcome(reports: readonly IScenarioReport[]): Outcome {
    if (reports.some(report => report.outcome === 'error')) {
        return 'error';
    }
    if (reports.some(report => report.outcome === 'fail')) {
        return 'fail';
    }
    if (reports.every(report => report.outcome === 'skipped')) {
        return 'skipped';
    }

    return 'pass';
}

/**
 * Records what the run executed against.
 *
 * Image digests are resolved even when a floating tag was requested, so a run stays attributable to
 * exact image content after the tag has moved on.
 *
 * @param {Sut} sut - The deployment.
 * @param {string | undefined} browserVersion - The browser version observed, when one was.
 * @returns {Promise<IEnvironmentInfo>} The environment.
 */
async function describeEnvironment(sut: Sut, browserVersion: string | undefined): Promise<IEnvironmentInfo> {
    const images = await sut.images();
    const clientDigest = await imageDigest(config.docker.clientImage);

    return {
        baseUrl: config.sut.baseUrl,
        browserVersion,
        cpuCount: host.cpuCount,
        dockerVersion: await dockerServerVersion(),
        images: {
            ...images,
            client: clientDigest ?? config.docker.clientImage
        },
        nodeVersion: host.nodeVersion,
        platform: host.platform,
        sutMode: config.sut.mode,
        totalMemoryMb: host.totalMemoryMb
    };
}

/**
 * Produces a report describing what a run would do, without touching Docker.
 *
 * Useful for reviewing what a seed will actually inject, and for exercising the scheduling and
 * reporting code where no container runtime is available.
 *
 * @param {IRunOptions} options - How the run was invoked.
 * @param {readonly IScenarioConfig[]} scenarios - The scenarios that would run.
 * @param {string} runId - The run id.
 * @param {number} epochMs - The run epoch.
 * @returns {IChaosReport} The report.
 */
function dryRunReport(
        options: IRunOptions,
        scenarios: readonly IScenarioConfig[],
        runId: string,
        epochMs: number): IChaosReport {
    const reports: IScenarioReport[] = scenarios.map(scenario => {
        const groupCount = containerCount(scenario.participants);
        const schedule = buildSchedule({
            durationScale: options.durationScale,
            groupCount,
            participantNames: participantNames(scenario.participants),
            scenario,
            seed: options.seed
        });

        log.info(
            `${scenario.id}: ${scenario.participants} participant(s) in ${groupCount} container(s), `
            + `${schedule.faults.length} fault(s)`);

        for (const fault of schedule.faults) {
            log.info(
                `  +${formatMs(fault.atMs)} ${fault.type} -> ${fault.target} for `
                + `${formatMs(fault.durationMs)} ${JSON.stringify(fault.params)}`);
        }
        for (const kind of schedule.skipped) {
            log.warn(`  not exercised: ${kind}`);
        }

        return {
            clientGroups: Array.from({ length: groupCount }, (_, index) => index + 1),
            config: scenario,
            diagnoses: [],
            faults: schedule.faults.map(fault => ({
                ...fault,
                affectedParticipants: [],
                healedAtMs: null,
                injectedAtMs: null,
                skipReason: 'dry run',
                status: 'skipped' as const
            })),
            outages: [],
            outcome: 'skipped',
            participants: [],
            phases: emptyPhases(),
            roomName: '(dry run)',
            serverEvidence: emptyServerEvidence(),
            skipReason: 'dry run',
            skippedFaultKinds: schedule.skipped,
            sloResults: []
        };
    });

    return {
        createdAt: new Date(epochMs).toISOString(),
        durationMs: Date.now() - epochMs,
        environment: {
            baseUrl: config.sut.baseUrl,
            cpuCount: host.cpuCount,
            nodeVersion: host.nodeVersion,
            platform: host.platform,
            sutMode: config.sut.mode,
            totalMemoryMb: host.totalMemoryMb
        },
        outcome: 'skipped',
        runId,
        runLevelDiagnoses: [],
        scenarios: reports,
        schemaVersion: 1,
        seed: options.seed,
        sloSummary: summariseSlos([])
    };
}

/**
 * Runs the requested scenarios and returns the report.
 *
 * Scenarios run smallest first and share one deployment, which is what makes the cross-tier comparison
 * possible: the two participant conference and the three participant conference face the same
 * deployment, so a difference between them is a property of the deployment rather than of the run.
 *
 * @param {IRunOptions} options - How the run was invoked.
 * @returns {Promise<IChaosReport>} The report, whatever the outcome.
 */
export async function runChaos(options: IRunOptions): Promise<IChaosReport> {
    const epochMs = Date.now();
    const runId = randomUUID();
    const scenarios = scenariosFor(options.tiers).map(
        scenario => scaleDurations(scenario, options.durationScale));

    preflight(scenarios);

    if (options.dryRun) {
        return dryRunReport(options, scenarios, runId, epochMs);
    }

    await assertDockerAvailable();

    const fleet = new ClientFleet();
    const netem = new NetemController();
    const sut = new Sut();
    const reports: IScenarioReport[] = [];
    let browserVersion: string | undefined;

    try {
        // Images first, so a cold machine spends its pull time before anything is timing.
        await netem.prepare();
        await fleet.prepare();
        await sut.start();

        for (const scenario of scenarios) {
            const runner = new ScenarioRunner({
                durationScale: options.durationScale,
                epochMs,
                fleet,
                netem,
                scenario,
                seed: options.seed,
                sut
            });

            reports.push(await runner.run());
            browserVersion = browserVersion ?? runner.browserVersion;
        }
    } finally {
        // Impairments are network namespace state and would outlive a crash, so they are withdrawn
        // first and regardless of how the run ended.
        await netem.clearAll();
        await sut.collectLogs(outputDir());
        await fleet.collectLogs(path.join(outputDir(), 'clients'));
        await sut.stop();
    }

    return {
        createdAt: new Date(epochMs).toISOString(),
        durationMs: Date.now() - epochMs,
        environment: await describeEnvironment(sut, browserVersion),
        outcome: overallOutcome(reports),
        runId,
        runLevelDiagnoses: diagnoseRun(reports),
        scenarios: reports,
        schemaVersion: 1,
        seed: options.seed,
        sloSummary: summariseSlos(reports.flatMap(report => report.sloResults))
    };
}
