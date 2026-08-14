import { IHealthPoint, IParticipantHealth } from './analysis/health';
import {
    IFaultExecution,
    IOutage,
    IParticipantReport,
    IScenarioPhases,
    ISloResult,
    ISloSummary,
    MediaKind,
    Outcome,
    Severity
} from './types';
import { percentileOf } from './util';

/** How long before the end of a scenario to look when asking whether it ended healthy. */
const FINAL_WINDOW_MS = 10_000;

/**
 * How long after media first establishes to treat as still settling.
 *
 * A WebRTC stream does not reach its steady frame rate the instant it starts: the decoder waits for a
 * key frame and the bandwidth estimator ramps, which routinely shows up as a sub-second freeze a few
 * seconds in. Counting that against steady-state availability would penalise every run for normal
 * start-up behaviour, and how long establishment takes is already graded by `media.establish.p95`.
 */
const ESTABLISH_SETTLE_MS = 5_000;

/** Everything the SLO evaluation reads. */
export interface ISloInputs {
    faults: readonly IFaultExecution[];
    healthByParticipant: ReadonlyMap<string, IParticipantHealth>;
    outages: readonly IOutage[];
    participants: readonly IParticipantReport[];
    phases: IScenarioPhases;
    /** Diagnoses already produced for this scenario, used by the diagnostic coverage objective. */
    undiagnosedOutageIds: readonly string[];
}

/** One objective, before it has been measured. */
interface ISloDefinition {
    comparison: 'max' | 'min';
    description: string;
    id: string;
    /** Returns the measured value and any detail worth reporting, or null when nothing was measurable. */
    measure: (inputs: ISloInputs) => { detail?: string; value: number; } | null;
    severity: Severity;
    threshold: number;
    unit: string;
}

/**
 * The objectives a run is graded against.
 *
 * Two ideas make these usable as a CI gate rather than a source of noise.
 *
 * First, expected degradation is not a violation. Every fault carries a budget saying whether it may
 * interrupt media and how long recovery may take, so `outage.withinBudget` counts only interruptions
 * that broke a promise. Availability is measured separately inside and outside fault windows, because
 * the same number means different things in the two cases.
 *
 * Second, the objectives that would be flaky are warnings rather than errors. Diagnostic coverage and
 * sampling coverage are quality signals about the harness itself; they belong in the report, but a gap
 * in them should not fail somebody's pull request.
 */
const DEFINITIONS: ISloDefinition[] = [
    {
        comparison: 'min',
        description: 'Every participant joins the conference and connects ICE.',
        id: 'join.success',
        measure: inputs => {
            if (inputs.participants.length === 0) {
                return null;
            }

            const joined = inputs.participants.filter(p => p.joinedAtMs !== null);
            const failed = inputs.participants.filter(p => p.joinedAtMs === null);

            return {
                detail: failed.length > 0 ? `did not join: ${failed.map(p => p.name).join(', ')}` : undefined,
                value: joined.length / inputs.participants.length
            };
        },
        severity: 'error',
        threshold: 1,
        unit: 'ratio'
    },
    {
        comparison: 'max',
        description: 'Media is flowing within a reasonable time of joining.',
        id: 'media.establish.p95',
        measure: inputs => {
            // Measured from the moment the conference was complete, not from each participant's own
            // join. The first participant cannot possibly have usable media until someone else has
            // arrived, so measuring from its own join would charge it for the others' start-up time and
            // report a property of the harness rather than of the deployment.
            const joins = inputs.participants
                .map(p => p.joinedAtMs)
                .filter((value): value is number => value !== null);
            const completeAtMs = joins.length > 0 ? Math.max(...joins) : 0;
            const times = inputs.participants
                .map(p => p.mediaEstablishedAtMs === null || p.joinedAtMs === null
                    ? null
                    : Math.max(p.mediaEstablishedAtMs - Math.max(p.joinedAtMs, completeAtMs), 0))
                .filter((value): value is number => value !== null);
            const never = inputs.participants.filter(p => p.mediaEstablishedAtMs === null);

            if (times.length === 0) {
                return null;
            }

            return {
                detail: never.length > 0 ? `never had media: ${never.map(p => p.name).join(', ')}` : undefined,
                value: percentileOf(times, 95) ?? 0
            };
        },
        severity: 'error',
        threshold: 15_000,
        unit: 'ms'
    },
    {
        comparison: 'min',
        description: 'Audio is usable outside fault windows.',
        id: 'steady.audio.availability',
        measure: inputs => availability(inputs, 'audio', false),
        severity: 'error',
        threshold: 0.99,
        unit: 'ratio'
    },
    {
        comparison: 'min',
        description: 'Video is usable outside fault windows.',
        id: 'steady.video.availability',
        measure: inputs => availability(inputs, 'video', false),
        severity: 'error',
        threshold: 0.97,
        unit: 'ratio'
    },
    {
        comparison: 'min',
        description: 'Audio survives faults that are not allowed to interrupt it.',
        id: 'fault.audio.availability',
        measure: inputs => availability(inputs, 'audio', true),
        severity: 'error',
        threshold: 0.95,
        unit: 'ratio'
    },
    {
        comparison: 'min',
        description: 'Video survives faults that are not allowed to interrupt it.',
        id: 'fault.video.availability',
        measure: inputs => availability(inputs, 'video', true),
        severity: 'warn',
        threshold: 0.9,
        unit: 'ratio'
    },
    {
        comparison: 'max',
        description: 'No interruption exceeds what the active fault was allowed to cause.',
        id: 'outage.withinBudget',
        measure: inputs => {
            const over = inputs.outages.filter(outage => outage.overBudget);

            return {
                detail: over.length > 0
                    ? over.slice(0, 5).map(o => `${o.id} (${o.durationMs}ms)`).join(', ')
                    : undefined,
                value: over.length
            };
        },
        severity: 'error',
        threshold: 0,
        unit: 'count'
    },
    {
        comparison: 'max',
        description: 'Audio comes back promptly once a fault is withdrawn.',
        id: 'recovery.audio.p95',
        measure: inputs => recovery(inputs, 'audio', 95),
        severity: 'error',
        threshold: 8_000,
        unit: 'ms'
    },
    {
        comparison: 'max',
        description: 'Video comes back promptly once a fault is withdrawn.',
        id: 'recovery.video.p95',
        measure: inputs => recovery(inputs, 'video', 95),
        severity: 'error',
        threshold: 12_000,
        unit: 'ms'
    },
    {
        comparison: 'max',
        description: 'No participant takes an unreasonable time to recover.',
        id: 'recovery.max',
        measure: inputs => {
            const times = inputs.outages
                .map(outage => outage.recoveryMs)
                .filter((value): value is number => value !== null);

            if (times.length === 0) {
                return null;
            }

            const worst = Math.max(...times);
            const slowest = inputs.outages.find(outage => outage.recoveryMs === worst);

            return {
                detail: slowest ? `${slowest.participant} ${slowest.mediaKind} (${slowest.id})` : undefined,
                value: worst
            };
        },
        severity: 'error',
        threshold: 25_000,
        unit: 'ms'
    },
    {
        comparison: 'min',
        description: 'Every participant has usable media again by the end of the scenario.',
        id: 'end.allHealthy',
        measure: inputs => {
            if (inputs.healthByParticipant.size === 0) {
                return null;
            }

            const from = Math.max(inputs.phases.recoveryEndMs - FINAL_WINDOW_MS, inputs.phases.recoveryStartMs);
            const unhealthy: string[] = [];
            let healthy = 0;

            for (const [ name, health ] of inputs.healthByParticipant) {
                const final = health.points.filter(point => point.tMs >= from);

                if (final.some(point => point.audioOk && point.videoOk)) {
                    healthy++;
                } else {
                    unhealthy.push(name);
                }
            }

            return {
                detail: unhealthy.length > 0 ? `still unhealthy: ${unhealthy.join(', ')}` : undefined,
                value: healthy / inputs.healthByParticipant.size
            };
        },
        severity: 'error',
        threshold: 1,
        unit: 'ratio'
    },
    {
        comparison: 'min',
        description: 'Every interruption is attributed to a component.',
        id: 'diagnosis.coverage',
        measure: inputs => {
            if (inputs.outages.length === 0) {
                return null;
            }

            const explained = inputs.outages.length - inputs.undiagnosedOutageIds.length;

            return {
                detail: inputs.undiagnosedOutageIds.length > 0
                    ? `unattributed: ${inputs.undiagnosedOutageIds.slice(0, 5).join(', ')}`
                    : undefined,
                value: explained / inputs.outages.length
            };
        },

        // A warning, not an error: an unrecognised signature is a gap in the rule set rather than a
        // defect in the deployment, and it should not fail somebody's pull request.
        severity: 'warn',
        threshold: 1,
        unit: 'ratio'
    },
    {
        comparison: 'max',
        description: 'Sampling was not interrupted for reasons no fault explains.',
        id: 'probe.unexplainedGaps',
        measure: inputs => {
            const unexpected = inputs.participants.flatMap(p => p.probeGaps.filter(gap => !gap.expected));

            return {
                detail: unexpected.length > 0
                    ? unexpected.slice(0, 3).map(gap => gap.reason).join('; ')
                    : undefined,
                value: unexpected.length
            };
        },
        severity: 'warn',
        threshold: 0,
        unit: 'count'
    }
];

/**
 * Grades a scenario against every objective.
 *
 * @param {ISloInputs} inputs - The scenario's measurements.
 * @returns {ISloResult[]} One result per objective, in definition order.
 */
export function evaluateSlos(inputs: ISloInputs): ISloResult[] {
    return DEFINITIONS.map(definition => {
        const measured = definition.measure(inputs);

        if (measured === null) {
            return {
                actual: null,
                comparison: definition.comparison,
                description: definition.description,
                detail: 'nothing to measure',
                id: definition.id,
                outcome: 'skipped' as Outcome,
                severity: definition.severity,
                threshold: definition.threshold,
                unit: definition.unit
            };
        }

        const met = definition.comparison === 'min'
            ? measured.value >= definition.threshold
            : measured.value <= definition.threshold;

        return {
            actual: measured.value,
            comparison: definition.comparison,
            description: definition.description,
            detail: measured.detail,
            id: definition.id,
            outcome: met ? 'pass' : 'fail',
            severity: definition.severity,
            threshold: definition.threshold,
            unit: definition.unit
        };
    });
}

/**
 * Whether a set of results should be treated as a failure.
 *
 * Only objectives marked as errors can fail a run; warnings are reported and counted.
 *
 * @param {readonly ISloResult[]} results - The results.
 * @returns {boolean} True when at least one error-severity objective failed.
 */
export function hasBlockingFailure(results: readonly ISloResult[]): boolean {
    return results.some(result => result.outcome === 'fail' && result.severity === 'error');
}

/**
 * Counts results by outcome.
 *
 * @param {readonly ISloResult[]} results - The results.
 * @returns {ISloSummary} The counts.
 */
export function summariseSlos(results: readonly ISloResult[]): ISloSummary {
    return {
        errors: results.filter(r => r.outcome === 'fail' && r.severity === 'error').length,
        passed: results.filter(r => r.outcome === 'pass').length,
        skipped: results.filter(r => r.outcome === 'skipped').length,
        warnings: results.filter(r => r.outcome === 'fail' && r.severity === 'warn').length
    };
}

/**
 * Measures how often media was usable, either inside or outside fault windows.
 *
 * Inside fault windows, only the moments when no active fault was permitted to interrupt this kind of
 * media are counted. Grading a participant on audio while the bridge is deliberately blackholed would
 * measure the fault, not the deployment.
 *
 * @param {ISloInputs} inputs - The scenario's measurements.
 * @param {MediaKind} kind - Which media to measure.
 * @param {boolean} duringFaults - True to measure inside fault windows, false for outside.
 * @returns {object | null} The ratio, or null when there was nothing to measure.
 */
function availability(
        inputs: ISloInputs,
        kind: MediaKind,
        duringFaults: boolean): { detail?: string; value: number; } | null {
    let total = 0;
    let usable = 0;
    const worst = new Map<string, number>();

    for (const [ name, health ] of inputs.healthByParticipant) {
        let participantTotal = 0;
        let participantUsable = 0;

        for (const point of health.points) {
            const active = activeAt(inputs.faults, point.tMs);
            const permitted = active.some(fault =>
                kind === 'audio' ? fault.impact.allowsAudioOutage : fault.impact.allowsVideoOutage);

            if (duringFaults) {
                if (active.length === 0 || permitted) {
                    continue;
                }
            } else if (active.length > 0 || isSettling(inputs, health, point.tMs)) {
                // Steady state means "nothing is wrong and nothing has just been put right". Recovery
                // after a fault and ramp-up after establishment each have their own objective, so
                // counting them here as well would penalise the same behaviour twice.
                continue;
            }

            participantTotal++;

            if (isOk(point, kind)) {
                participantUsable++;
            }
        }

        if (participantTotal > 0) {
            worst.set(name, participantUsable / participantTotal);
        }

        total += participantTotal;
        usable += participantUsable;
    }

    if (total === 0) {
        return null;
    }

    const sorted = [ ...worst.entries() ].sort((a, b) => a[1] - b[1]);
    const lowest = sorted[0];

    return {
        detail: lowest && lowest[1] < 1
            ? `worst participant ${lowest[0]} at ${(lowest[1] * 100).toFixed(1)}%`
            : undefined,
        value: usable / total
    };
}

/**
 * The percentile of recovery times for one media kind.
 *
 * @param {ISloInputs} inputs - The scenario's measurements.
 * @param {MediaKind} kind - Which media to measure.
 * @param {number} percentile - The percentile to take.
 * @returns {object | null} The value, or null when nothing recovered from a fault.
 */
function recovery(
        inputs: ISloInputs,
        kind: MediaKind,
        percentile: number): { detail?: string; value: number; } | null {
    const times = inputs.outages
        .filter(outage => outage.mediaKind === kind)
        .map(outage => outage.recoveryMs)
        .filter((value): value is number => value !== null);

    if (times.length === 0) {
        return null;
    }

    return {
        detail: `${times.length} recovery/recoveries measured`,
        value: percentileOf(times, percentile) ?? 0
    };
}

/**
 * Whether an instant falls in a window the conference is allowed to still be settling in.
 *
 * Two such windows: shortly after this participant's media first established, and within a fault's
 * recovery budget after it was withdrawn.
 *
 * @param {ISloInputs} inputs - The scenario's measurements.
 * @param {IParticipantHealth} health - The participant's timeline.
 * @param {number} tMs - The instant.
 * @returns {boolean} True when the instant is not steady state.
 */
function isSettling(inputs: ISloInputs, health: IParticipantHealth, tMs: number): boolean {
    const established = health.firstHealthyMs;

    if (established !== null && tMs > established && tMs <= established + ESTABLISH_SETTLE_MS) {
        return true;
    }

    return inputs.faults.some(fault => fault.healedAtMs !== null
        && tMs > fault.healedAtMs
        && tMs <= fault.healedAtMs + fault.impact.recoveryBudgetMs);
}

/**
 * The faults that were active at an instant.
 *
 * @param {readonly IFaultExecution[]} faults - Faults as executed.
 * @param {number} tMs - The instant.
 * @returns {IFaultExecution[]} The active faults.
 */
function activeAt(faults: readonly IFaultExecution[], tMs: number): IFaultExecution[] {
    return faults.filter(fault => fault.injectedAtMs !== null
        && fault.injectedAtMs <= tMs
        && tMs <= (fault.healedAtMs ?? Number.MAX_SAFE_INTEGER));
}

/**
 * Whether one media kind was usable at a point.
 *
 * @param {IHealthPoint} point - The point.
 * @param {MediaKind} kind - Which media.
 * @returns {boolean} True when usable.
 */
function isOk(point: IHealthPoint, kind: MediaKind): boolean {
    return kind === 'audio' ? point.audioOk : point.videoOk;
}
