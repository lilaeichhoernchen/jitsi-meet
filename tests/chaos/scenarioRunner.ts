import path from 'path';

import { diagnoseScenario } from './analysis/diagnose';
import { IParticipantHealth, buildHealthTimeline } from './analysis/health';
import { findOutages } from './analysis/outages';
import { config } from './config';
import { createFault } from './faults/registry';
import { buildSchedule } from './faults/scheduler';
import { Fault, IFaultRuntime } from './faults/types';
import { ClientFleet } from './infra/clients';
import { NetemController } from './infra/netem';
import { Sut } from './infra/sut';
import { logger } from './logger';
import { ChaosParticipant } from './participants/ChaosParticipant';
import { outputDir } from './paths';
import { evaluateSlos, hasBlockingFailure } from './slo';
import {
    IFaultExecution,
    IOutage,
    IParticipantReport,
    IScenarioConfig,
    IScenarioPhases,
    IScenarioReport,
    IScheduledFault,
    IServerEvidence,
    ISloResult
} from './types';
import { errorMessage, formatMs, mapWithConcurrency, sleep } from './util';

/** A fault paired with the record of what happened when it ran. */
interface IActiveFault {
    execution: IFaultExecution;
    fault: Fault;
}

/** What a scenario runner needs. */
export interface IScenarioRunnerOptions {
    /** The factor the scenario's phase durations were scaled by; also scales fault durations and gaps. */
    durationScale: number;

    /** The harness epoch, shared by every scenario so the report has one timeline. */
    epochMs: number;
    fleet: ClientFleet;
    netem: NetemController;
    scenario: IScenarioConfig;
    seed: number;
    sut: Sut;
}

/**
 * How many browser containers a participant count needs.
 *
 * @param {number} participants - The participant count.
 * @returns {number} The container count.
 */
export function containerCount(participants: number): number {
    return Math.max(Math.ceil(participants / config.participants.perContainer), 1);
}

/**
 * The stable participant names for a scenario.
 *
 * @param {number} participants - How many to name.
 * @returns {string[]} Names such as `p01`.
 */
export function participantNames(participants: number): string[] {
    return Array.from({ length: participants }, (_, i) => `p${String(i + 1).padStart(2, '0')}`);
}

/**
 * An all-zero phase record, for scenarios that never ran.
 *
 * @returns {IScenarioPhases} The phases.
 */
export function emptyPhases(): IScenarioPhases {
    return {
        baselineEndMs: 0,
        baselineStartMs: 0,
        chaosEndMs: 0,
        chaosStartMs: 0,
        recoveryEndMs: 0,
        recoveryStartMs: 0
    };
}

/**
 * An empty server evidence record, for scenarios that never ran.
 *
 * @returns {IServerEvidence} The evidence.
 */
export function emptyServerEvidence(): IServerEvidence {
    return {
        bridgeHealthGaps: [],
        bridgeLogMatches: [],
        bridgeRestartCount: 0,
        bridgeStats: []
    };
}

/**
 * Runs one scenario from end to end.
 *
 * A scenario has three phases, and each earns its place.
 *
 * The **baseline** runs with nothing broken. Without it, a failure during chaos could not be told
 * apart from a deployment that never worked, and the cross-tier diagnosis — the one that concludes
 * "two participants work, three do not, so look at the bridge" — would have nothing to compare.
 *
 * The **chaos** phase executes the seeded schedule, injecting and healing on a timeline.
 *
 * The **recovery** phase runs with everything healed. It is what turns "did it come back" into a
 * measurement rather than an assumption.
 */
export class ScenarioRunner {
    private readonly _active = new Map<string, IActiveFault>();
    private readonly _executions: IFaultExecution[] = [];
    private readonly _log;
    private readonly _options: IScenarioRunnerOptions;
    private readonly _participants: ChaosParticipant[] = [];
    private readonly _roomName: string;
    private readonly _serverEvidence = emptyServerEvidence();

    private _bridgeUnhealthySinceMs: number | null = null;
    private _pumping = false;
    private _skippedFaultKinds: string[] = [];

    /**
     * @param {IScenarioRunnerOptions} options - Scenario, shared infrastructure and seed.
     */
    constructor(options: IScenarioRunnerOptions) {
        this._options = options;
        this._log = logger.child(options.scenario.id);

        // The timestamp keeps concurrent runs against a shared deployment from colliding, and the seed
        // makes a room name traceable back to the run that created it.
        this._roomName = [
            config.roomPrefix,
            options.scenario.id,
            options.seed,
            Date.now().toString(36)
        ].join('-').toLowerCase();
    }

    /**
     * The browser version observed, once a participant has started.
     *
     * @returns {string | undefined} The version.
     */
    get browserVersion(): string | undefined {
        return this._participants.find(p => p.browserVersion !== undefined)?.browserVersion;
    }

    /**
     * Runs the scenario and produces its report.
     *
     * Never throws: a scenario that fails to start is reported as an error so the remaining scenarios
     * still run and the report still describes what happened.
     *
     * @returns {Promise<IScenarioReport>} The report.
     */
    async run(): Promise<IScenarioReport> {
        const { scenario } = this._options;
        const phases = emptyPhases();
        let error: string | undefined;

        // Held outside the try so that teardown can always wait for it. An abandoned sampling loop would
        // otherwise keep touching browsers that are being shut down, and reject with nobody listening.
        let pump: Promise<void> = Promise.resolve();

        this._log.info(scenario.description);

        try {
            await this._startParticipants();

            this._pumping = true;
            pump = this._pumpLoop();

            phases.baselineStartMs = this._nowMs();
            this._log.info(`Baseline for ${formatMs(scenario.baselineMs)}`);
            await sleep(scenario.baselineMs);
            phases.baselineEndMs = this._nowMs();

            phases.chaosStartMs = this._nowMs();
            await this._runChaos(phases.chaosStartMs);
            phases.chaosEndMs = this._nowMs();

            phases.recoveryStartMs = this._nowMs();
            this._log.info(`Recovery for ${formatMs(scenario.recoveryMs)}`);
            await sleep(scenario.recoveryMs);
            phases.recoveryEndMs = this._nowMs();

            this._pumping = false;
        } catch (caught) {
            error = errorMessage(caught);
            this._log.error(`Scenario aborted: ${error}`);
        } finally {
            this._pumping = false;

            try {
                await pump;
            } catch (caught) {
                this._log.warn(`Sampling stopped early: ${errorMessage(caught)}`);
            }

            await this._healEverything();
            await this._stopParticipants();
        }

        return this._buildReport(phases, error);
    }

    /**
     * Milliseconds since the run epoch.
     *
     * @returns {number} The offset.
     */
    private _nowMs(): number {
        return Date.now() - this._options.epochMs;
    }

    /**
     * The runtime handed to faults.
     *
     * @returns {IFaultRuntime} The runtime.
     */
    private _runtime(): IFaultRuntime {
        return {
            fleet: this._options.fleet,
            netem: this._options.netem,
            participants: this._participants,
            sut: this._options.sut
        };
    }

    /**
     * Brings up the browser containers and joins every participant.
     *
     * Participants join in bounded batches. Opening every session at once would have them all
     * negotiating simultaneously, which on a busy host produces join timeouts that say nothing about
     * the deployment.
     *
     * @returns {Promise<void>}
     */
    private async _startParticipants(): Promise<void> {
        const { epochMs, fleet, scenario } = this._options;
        const names = participantNames(scenario.participants);

        await fleet.recreate(containerCount(scenario.participants));

        for (const [ index, name ] of names.entries()) {
            this._participants.push(new ChaosParticipant({
                epochMs,
                group: fleet.group(Math.floor(index / config.participants.perContainer) + 1),
                name,

                // The first `senders` participants publish; the rest subscribe only.
                role: index < scenario.senders ? 'sender' : 'receiver',
                roomName: this._roomName,
                scenario
            }));
        }

        this._log.info(
            `Joining ${scenario.participants} participant(s), ${scenario.senders} sending, `
            + `in room ${this._roomName}`);

        await mapWithConcurrency(this._participants, config.participants.joinBatchSize, async participant => {
            try {
                await participant.start();
            } catch (error) {
                // A participant that cannot join is a finding, not a reason to abandon the scenario.
                // The join success objective is what turns it into a failure.
                participant.markFailed(error);
            }
        });

        const joined = this._participants.filter(p => p.joinedAtMs !== null).length;

        if (joined === 0) {
            throw new Error('No participant managed to join the conference');
        }

        this._log.info(`${joined}/${scenario.participants} participant(s) joined`);
    }

    /**
     * Executes the fault schedule.
     *
     * @param {number} chaosStartMs - When the chaos phase began, relative to the run epoch.
     * @returns {Promise<void>}
     */
    private async _runChaos(chaosStartMs: number): Promise<void> {
        const { durationScale, fleet, scenario, seed } = this._options;
        const schedule = buildSchedule({
            durationScale,
            groupCount: fleet.groups.length,
            participantNames: this._participants.map(p => p.name),
            scenario,
            seed
        });

        this._skippedFaultKinds = schedule.skipped;

        for (const kind of schedule.skipped) {
            this._log.warn(`Not exercised: ${kind}`);
        }

        this._log.info(`Chaos phase: ${schedule.faults.length} fault(s) over ${formatMs(scenario.chaosMs)}`);

        const healings: Promise<void>[] = [];

        for (const spec of schedule.faults) {
            await this._sleepUntil(chaosStartMs + spec.atMs);

            const started = await this._inject(spec);

            if (started) {
                healings.push(this._healAfter(started, spec.durationMs));
            }
        }

        await this._sleepUntil(chaosStartMs + scenario.chaosMs);
        await Promise.all(healings);
    }

    /**
     * Waits until a point on the run timeline.
     *
     * @param {number} tMs - The target offset from the run epoch.
     * @returns {Promise<void>}
     */
    private async _sleepUntil(tMs: number): Promise<void> {
        const remaining = tMs - this._nowMs();

        if (remaining > 0) {
            await sleep(remaining);
        }
    }

    /**
     * Injects one fault, recording what happened either way.
     *
     * @param {IScheduledFault} spec - The schedule entry.
     * @returns {Promise<IActiveFault | null>} The active fault, or null when it did not start.
     */
    private async _inject(spec: IScheduledFault): Promise<IActiveFault | null> {
        const fault = createFault(spec);
        const runtime = this._runtime();
        const execution: IFaultExecution = {
            ...spec,
            affectedParticipants: fault.affected(runtime),
            healedAtMs: null,
            injectedAtMs: null,
            status: 'skipped'
        };

        this._executions.push(execution);

        const unavailable = fault.unavailableReason(runtime);

        if (unavailable !== null) {
            execution.skipReason = unavailable;
            this._log.warn(`Skipping ${spec.id} (${spec.type}): ${unavailable}`);

            return null;
        }

        try {
            await fault.inject(runtime);
            execution.injectedAtMs = this._nowMs();
            execution.status = 'injected';
            this._active.set(execution.id, {
                execution,
                fault
            });

            if (spec.type === 'jvb_restart') {
                this._serverEvidence.bridgeRestartCount++;
            }

            this._log.info(`+${formatMs(execution.injectedAtMs)} inject ${execution.id}: ${fault.describe()}`);

            return {
                execution,
                fault
            };
        } catch (error) {
            execution.status = 'failed';
            execution.skipReason = errorMessage(error);
            this._log.error(`Could not inject ${spec.id} (${spec.type}): ${execution.skipReason}`);

            // Healed anyway: injection may have applied part of its change before failing.
            await this._safeHeal(fault);

            return null;
        }
    }

    /**
     * Heals a fault once its duration has elapsed.
     *
     * @param {IActiveFault} active - The fault to heal.
     * @param {number} durationMs - How long to leave it in place.
     * @returns {Promise<void>}
     */
    private async _healAfter(active: IActiveFault, durationMs: number): Promise<void> {
        await sleep(durationMs);
        await this._heal(active);
    }

    /**
     * Heals one fault, if it is still active.
     *
     * @param {IActiveFault} active - The fault to heal.
     * @returns {Promise<void>}
     */
    private async _heal(active: IActiveFault): Promise<void> {
        if (!this._active.has(active.execution.id)) {
            return;
        }

        // Removed from the active set first, so the sampling pump stops treating a control channel
        // failure as expected from the moment healing begins.
        this._active.delete(active.execution.id);
        await this._safeHeal(active.fault);
        active.execution.healedAtMs = this._nowMs();
        active.execution.status = 'healed';
        this._log.info(`+${formatMs(active.execution.healedAtMs)} heal ${active.execution.id}`);
    }

    /**
     * Heals a fault, swallowing failures so teardown always completes.
     *
     * @param {Fault} fault - The fault.
     * @returns {Promise<void>}
     */
    private async _safeHeal(fault: Fault): Promise<void> {
        try {
            await fault.heal(this._runtime());
        } catch (error) {
            this._log.error(`Could not heal ${fault.spec.type}: ${errorMessage(error)}`);
        }
    }

    /**
     * Heals every fault still in place.
     *
     * @returns {Promise<void>}
     */
    private async _healEverything(): Promise<void> {
        for (const active of [ ...this._active.values() ]) {
            await this._heal(active);
        }
    }

    /**
     * Drains samples and polls the deployment for as long as the scenario is running.
     *
     * @returns {Promise<void>}
     */
    private async _pumpLoop(): Promise<void> {
        while (this._pumping) {
            await sleep(config.sampling.drainIntervalMs);
            await this._drainAll();
            await this._pollServer();
        }

        // One final pass, so the last seconds of the recovery phase reach the report.
        await this._drainAll();
    }

    /**
     * Drains every participant, telling each whether its control channel is expected to be down.
     *
     * @returns {Promise<void>}
     */
    private async _drainAll(): Promise<void> {
        await Promise.all(this._participants.map(participant => {
            const breaking = [ ...this._active.values() ].find(active =>
                active.fault.breaksControlChannel
                && active.execution.affectedParticipants.includes(participant.name));

            return participant.drain(
                breaking ? `${breaking.execution.type} (${breaking.execution.id}) is active` : null);
        }));
    }

    /**
     * Records what the deployment says about itself.
     *
     * @returns {Promise<void>}
     */
    private async _pollServer(): Promise<void> {
        const { sut } = this._options;
        const healthy = await sut.jvbHealthy();
        const now = this._nowMs();

        if (!healthy && this._bridgeUnhealthySinceMs === null) {
            this._bridgeUnhealthySinceMs = now;
            this._serverEvidence.bridgeHealthGaps.push({
                endMs: null,
                startMs: now
            });
        } else if (healthy && this._bridgeUnhealthySinceMs !== null) {
            const gap = this._serverEvidence.bridgeHealthGaps.at(-1);

            if (gap) {
                gap.endMs = now;
            }
            this._bridgeUnhealthySinceMs = null;
        }

        const stats = await sut.jvbStats();

        if (stats) {
            this._serverEvidence.bridgeStats.push({
                atMs: now,
                conferences: stats.conferences,
                endpointsSendingAudio: stats.endpoints_sending_audio,
                endpointsSendingVideo: stats.endpoints_sending_video,
                participants: stats.participants
            });
        }
    }

    /**
     * Shuts every participant down and writes its captured log.
     *
     * @returns {Promise<void>}
     */
    private async _stopParticipants(): Promise<void> {
        const directory = path.join(outputDir(), 'participants', this._options.scenario.id);

        await mapWithConcurrency(
            this._participants,
            config.participants.joinBatchSize,
            participant => participant.stop(directory));
    }

    /**
     * Turns everything the scenario observed into its report.
     *
     * @param {IScenarioPhases} phases - The phase boundaries.
     * @param {string | undefined} error - Why the scenario aborted, when it did.
     * @returns {Promise<IScenarioReport>} The report.
     */
    private async _buildReport(phases: IScenarioPhases, error: string | undefined): Promise<IScenarioReport> {
        const { fleet, scenario, sut } = this._options;
        const healthByParticipant = new Map<string, IParticipantHealth>();

        for (const participant of this._participants) {
            healthByParticipant.set(participant.name, buildHealthTimeline({
                name: participant.name,
                role: participant.role,

                // Samples recorded after the recovery phase are from teardown, when participants are
                // hanging up one by one and everyone else legitimately stops receiving them. Grading
                // those would report a fault that is really just the scenario ending. The full,
                // unclamped series is still written to the artifacts as evidence.
                samples: participant.samples.filter(sample => sample.tMs <= phases.recoveryEndMs),
                scenario
            }));
        }

        const participants: IParticipantReport[] = this._participants.map(participant => ({
            clientGroup: participant.group.index,
            failure: participant.failure,
            joinedAtMs: participant.joinedAtMs,
            mediaEstablishedAtMs: healthByParticipant.get(participant.name)?.firstHealthyMs ?? null,
            name: participant.name,
            probeGaps: [ ...participant.probeGaps ],
            role: participant.role
        }));
        const outages: IOutage[] = [];

        for (const [ name, health ] of healthByParticipant) {
            outages.push(...findOutages(health, this._executions, scenario.id));
            this._log.debug(`${name}: ${health.points.length} health point(s)`);
        }

        this._serverEvidence.bridgeLogMatches = await sut.grepLogs(
            'jvb',
            /ICE failed|failed to|expired|health check|out ?of ?memory/i);

        const diagnoses = diagnoseScenario({
            faults: this._executions,
            healthByParticipant,
            outages,
            participants,
            scenario,
            server: this._serverEvidence
        });
        const undiagnosedOutageIds = diagnoses
            .filter(diagnosis => diagnosis.ruleId === 'UNDIAGNOSED')
            .flatMap(diagnosis => diagnosis.outageIds);
        const sloResults = evaluateSlos({
            faults: this._executions,
            healthByParticipant,
            outages,
            participants,
            phases,
            undiagnosedOutageIds
        });

        this._logSummary(outages, sloResults);

        return {
            clientGroups: fleet.groups.map(group => group.index),
            config: scenario,
            diagnoses,
            error,
            faults: this._executions,
            outages,
            outcome: error === undefined
                ? (hasBlockingFailure(sloResults) ? 'fail' : 'pass')
                : 'error',
            participants,
            phases,
            roomName: this._roomName,
            serverEvidence: this._serverEvidence,
            skippedFaultKinds: this._skippedFaultKinds,
            sloResults
        };
    }

    /**
     * Writes a human-readable summary of the scenario to the log.
     *
     * @param {readonly IOutage[]} outages - The outages found.
     * @param {readonly ISloResult[]} sloResults - The graded objectives.
     * @returns {void}
     */
    private _logSummary(outages: readonly IOutage[], sloResults: readonly ISloResult[]): void {
        const overBudget = outages.filter(outage => outage.overBudget).length;
        const completed = this._executions.filter(fault => fault.status === 'healed').length;

        this._log.info(
            `${outages.length} interruption(s), ${overBudget} beyond budget, ${completed} fault(s) completed`);

        for (const result of sloResults.filter(candidate => candidate.outcome === 'fail')) {
            const message = `${result.id}: ${result.actual} vs ${result.comparison} ${result.threshold} `
                + `${result.unit}${result.detail ? ` — ${result.detail}` : ''}`;

            if (result.severity === 'error') {
                this._log.error(message);
            } else {
                this._log.warn(message);
            }
        }
    }
}
