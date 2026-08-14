import { IFaultExecution, IOutage, MediaKind } from '../types';

import { IParticipantHealth } from './health';

/**
 * How many consecutive unhealthy points make an outage.
 *
 * One bad sampling interval is noise: a key frame request, a brief queue, a scheduler hiccup on a busy
 * test host. Three consecutive intervals at the default one second cadence is a real interruption that
 * a person in the call would notice.
 */
export const OUTAGE_MIN_POINTS = 3;

/**
 * Finds every media interruption in a participant's timeline.
 *
 * @param {IParticipantHealth} health - The participant's timeline.
 * @param {readonly IFaultExecution[]} faults - Faults as they were actually executed.
 * @param {string} scenarioId - Used to build stable outage ids.
 * @returns {IOutage[]} The outages, in time order.
 */
export function findOutages(
        health: IParticipantHealth,
        faults: readonly IFaultExecution[],
        scenarioId: string): IOutage[] {
    return [
        ...findForKind(health, faults, scenarioId, 'audio'),
        ...findForKind(health, faults, scenarioId, 'video')
    ].sort((a, b) => a.startMs - b.startMs);
}

/**
 * Finds interruptions of one media kind.
 *
 * @param {IParticipantHealth} health - The participant's timeline.
 * @param {readonly IFaultExecution[]} faults - Faults as executed.
 * @param {string} scenarioId - Used to build stable outage ids.
 * @param {MediaKind} kind - Which media to look at.
 * @returns {IOutage[]} The outages.
 */
function findForKind( // eslint-disable-line max-params
        health: IParticipantHealth,
        faults: readonly IFaultExecution[],
        scenarioId: string,
        kind: MediaKind): IOutage[] {
    const outages: IOutage[] = [];
    const ok = (index: number): boolean =>
        kind === 'audio' ? health.points[index].audioOk : health.points[index].videoOk;
    let runStart: number | null = null;
    let sequence = 0;

    /**
     * Closes the run that is currently open, if it is long enough to count.
     *
     * @param {number | null} recoveredAtMs - When health returned, or null if it never did.
     * @param {number} runLength - How many consecutive points were unhealthy.
     * @returns {void}
     */
    const closeRun = (recoveredAtMs: number | null, runLength: number): void => {
        if (runStart === null || runLength < OUTAGE_MIN_POINTS) {
            runStart = null;

            return;
        }

        const startMs = runStart;
        const endMs = recoveredAtMs;
        const active = faults.filter(fault => overlaps(fault, startMs, endMs));

        outages.push({
            activeFaultIds: active.map(fault => fault.id),
            durationMs: (endMs ?? startMs) - startMs,
            endMs,
            id: `${scenarioId}-${health.participant}-${kind}-${++sequence}`,
            mediaKind: kind,
            overBudget: isOverBudget(kind, endMs, active),
            participant: health.participant,
            recoveryMs: recoveryTime(endMs, active),
            startMs
        });
        runStart = null;
    };

    let runLength = 0;

    for (let i = 0; i < health.points.length; i++) {
        if (ok(i)) {
            closeRun(health.points[i].tMs, runLength);
            runLength = 0;
        } else {
            if (runStart === null) {
                runStart = health.points[i].tMs;
            }
            runLength++;
        }
    }

    // A run still open at the end never recovered, which is the most serious shape an outage can take.
    closeRun(null, runLength);

    return outages;
}

/**
 * Whether a fault was active at any point during a window.
 *
 * @param {IFaultExecution} fault - The fault.
 * @param {number} startMs - Window start.
 * @param {number | null} endMs - Window end, or null when it never ended.
 * @returns {boolean} True when the two overlap.
 */
function overlaps(fault: IFaultExecution, startMs: number, endMs: number | null): boolean {
    if (fault.injectedAtMs === null) {
        return false;
    }

    // An unhealed fault is treated as active to the end of time, which is correct: if healing failed,
    // it never stopped applying.
    const faultEnd = fault.healedAtMs ?? Number.MAX_SAFE_INTEGER;
    const windowEnd = endMs ?? Number.MAX_SAFE_INTEGER;

    return fault.injectedAtMs <= windowEnd && startMs <= faultEnd;
}

/**
 * Milliseconds from the last contributing fault being healed to media returning.
 *
 * @param {number | null} endMs - When the outage ended, or null.
 * @param {readonly IFaultExecution[]} active - Faults active during the outage.
 * @returns {number | null} The recovery time, or null when it cannot be attributed.
 */
function recoveryTime(endMs: number | null, active: readonly IFaultExecution[]): number | null {
    if (endMs === null) {
        return null;
    }

    const healedTimes = active
        .map(fault => fault.healedAtMs)
        .filter((value): value is number => value !== null);

    if (healedTimes.length === 0) {
        return null;
    }

    const lastHealMs = Math.max(...healedTimes);

    // Media that came back before the fault was withdrawn recovered on its own, which is not a
    // recovery time — the conference simply adapted.
    return endMs >= lastHealMs ? endMs - lastHealMs : null;
}

/**
 * Decides whether an outage exceeded what the active faults were allowed to cause.
 *
 * This is where objective pass and fail is drawn. Three cases:
 *
 *   * No fault was active. Any interruption at all is a violation.
 *   * A fault was active but its budget forbids an interruption of this kind. Also a violation — that
 *     is precisely the assertion, for instance that 15% packet loss must not silence anyone.
 *   * A fault was active and its budget permits the interruption. Then only the part that outlasts the
 *     fault counts, measured against the fault's recovery budget.
 *
 * @param {MediaKind} kind - Which media was interrupted.
 * @param {number | null} endMs - When it ended, or null.
 * @param {readonly IFaultExecution[]} active - Faults active during it.
 * @returns {boolean} True when the interruption is a violation.
 */
function isOverBudget(
        kind: MediaKind,
        endMs: number | null,
        active: readonly IFaultExecution[]): boolean {
    const permitting = active.filter(fault =>
        kind === 'audio' ? fault.impact.allowsAudioOutage : fault.impact.allowsVideoOutage);

    if (permitting.length === 0) {
        return true;
    }

    if (endMs === null) {
        return true;
    }

    // The most forgiving deadline among the faults that permit this interruption: while any of them is
    // still within its budget, the conference has not yet failed to recover.
    const deadlines = permitting.map(fault =>
        (fault.healedAtMs ?? Number.MAX_SAFE_INTEGER) + fault.impact.recoveryBudgetMs);

    return endMs > Math.max(...deadlines);
}
