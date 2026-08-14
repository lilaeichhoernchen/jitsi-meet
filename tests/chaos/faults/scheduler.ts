import { config } from '../config';
import { SeededRandom } from '../random';
import { FaultParams, FaultScope, FaultType, IImpactBudget, IScenarioConfig, IScheduledFault } from '../types';

/** How long to let the conference settle after the baseline before the first fault. */
const SETTLE_MS = 5_000;

/** Bounds on the gap between consecutive injections, before scaling. */
const GAP_MIN_MS = 6_000;
const GAP_MAX_MS = 14_000;

/** Floors that keep an aggressively scaled run from degenerating into simultaneous, instant faults. */
const MIN_GAP_MS = 3_000;
const MIN_DURATION_MS = 4_000;

/**
 * The share of the window's fault capacity the filler may consume.
 *
 * Capacity is the window length times the concurrency limit. Left unbounded, the filler keeps adding
 * faults until the window is saturated, and a conference under continuous disruption is not a chaos
 * test: there is no steady state left to compare against, no quiet period to recover in, and every
 * interruption has several plausible causes at once. Required coverage is exempt — a fault type that
 * must be exercised always is.
 */
const MAX_FILL_UTILISATION = 0.5;

/**
 * Applies the duration scale, never going below a floor.
 *
 * @param {number} valueMs - The unscaled value.
 * @param {number} scale - The factor to apply.
 * @param {number} floorMs - The smallest acceptable result.
 * @returns {number} The scaled value.
 */
function scaled(valueMs: number, scale: number, floorMs: number): number {
    return Math.max(Math.round(valueMs * scale), floorMs);
}

/** A fault type together with the place it is applied. */
interface IFaultKind {
    scope: FaultScope;
    type: FaultType;
}

/**
 * Every combination the scheduler can produce.
 *
 * Loss, latency and bandwidth appear twice, once against a browser container and once against the
 * bridge, because the direction of the impairment depends on which end it is applied to: a client's
 * egress is its uplink, the bridge's egress is everyone's downlink. Listing both makes it explicit
 * that a run covers both directions rather than leaving it to chance.
 */
const KINDS: IFaultKind[] = [
    { scope: 'client-group', type: 'packet_loss' },
    { scope: 'bridge', type: 'packet_loss' },
    { scope: 'client-group', type: 'packet_latency' },
    { scope: 'bridge', type: 'packet_latency' },
    { scope: 'client-group', type: 'bandwidth_limit' },
    { scope: 'bridge', type: 'bandwidth_limit' },
    { scope: 'bridge', type: 'udp_block' },
    { scope: 'bridge', type: 'jvb_restart' },
    { scope: 'participant', type: 'websocket_interrupt' },
    { scope: 'participant', type: 'cpu_throttle' },
    { scope: 'client-group', type: 'nic_down' }
];

/** What the scheduler was asked to produce. */
export interface IScheduleInputs {
    /**
     * The factor the scenario's phase durations were scaled by.
     *
     * Applied to fault durations and to the gaps between them as well, so a shortened run is a
     * proportionally smaller version of the full one rather than the same faults crammed into less
     * time. Without this, `--duration-scale 0.45` would roughly double the fault density and the
     * conference would be under near-continuous disruption — a different test, not a quicker one.
     */
    durationScale?: number;

    /** How many browser containers the scenario runs. */
    groupCount: number;

    /** The participants, used to pick per-session targets. */
    participantNames: readonly string[];

    scenario: IScenarioConfig;

    /** The seed. The same inputs and seed always produce the same schedule. */
    seed: number;
}

/** The schedule, plus anything that had to be left out. */
export interface ISchedule {
    faults: IScheduledFault[];

    /**
     * Fault kinds that were applicable but did not fit in the chaos window.
     *
     * Reported rather than silently dropped: a scenario that quietly stopped covering a fault type
     * would look identical to one that covered it and passed.
     */
    skipped: string[];
}

/**
 * Builds the fault schedule for a scenario.
 *
 * Coverage first, then chaos. Every applicable fault kind is placed once, in a seed-determined order,
 * so a run always exercises each fault type the scenario declares; the remaining time is then filled
 * with additional randomly chosen faults. Randomness decides ordering, timing, severity and targets —
 * never whether a fault type is tested at all.
 *
 * @param {IScheduleInputs} inputs - Scenario, topology and seed.
 * @returns {ISchedule} The schedule and anything left out.
 */
export function buildSchedule(inputs: IScheduleInputs): ISchedule {
    const { groupCount, participantNames, scenario } = inputs;
    const scale = inputs.durationScale ?? 1;
    const random = new SeededRandom(inputs.seed);
    const faults: IScheduledFault[] = [];
    const skipped: string[] = [];
    const applicable = KINDS.filter(kind => isApplicable(kind, scenario));
    let nextId = 1;
    let cursor = SETTLE_MS;
    let usedMs = 0;

    /**
     * Places one fault at or after a preferred time, or reports it as not fitting.
     *
     * @param {IFaultKind} kind - What to inject.
     * @param {number} desiredMs - The preferred start time.
     * @param {boolean} required - Whether to record it as skipped when it does not fit.
     * @returns {boolean} True when the fault was placed.
     */
    const place = (kind: IFaultKind, desiredMs: number, required: boolean): boolean => {
        const durationMs = durationFor(kind, random, scale);
        const params = paramsFor(kind, random, scenario);
        const impact = impactFor(kind, params);
        const target = targetFor(kind, random, groupCount, participantNames);

        // A fault must finish inside the chaos window, and must also leave room for the conference to
        // recover before the scenario ends. Without the second constraint the scheduler could place a
        // bridge restart near the end of the chaos phase, its recovery budget would run past the end of
        // the recovery phase, and the run would fail for a reason that says nothing about the
        // deployment.
        const latestStartMs = Math.min(
            scenario.chaosMs - durationMs,
            (scenario.chaosMs + scenario.recoveryMs) - durationMs - impact.recoveryBudgetMs);

        if (latestStartMs < SETTLE_MS) {
            if (required) {
                skipped.push(
                    `${kind.type}@${kind.scope}: needs ${durationMs}ms plus a ${impact.recoveryBudgetMs}ms `
                    + `recovery budget, which does not fit a ${scenario.chaosMs}ms chaos window followed by a `
                    + `${scenario.recoveryMs}ms recovery phase`);
            }

            return false;
        }

        const atMs = earliestStart(faults, Math.min(desiredMs, latestStartMs), durationMs, kind, target);

        if (atMs === null || atMs > latestStartMs) {
            if (required) {
                skipped.push(
                    `${kind.type}@${kind.scope}: no free slot at or before ${latestStartMs}ms that respects the `
                    + `limit of ${config.faults.maxConcurrent} concurrent fault(s)`);
            }

            return false;
        }

        faults.push({
            atMs,
            durationMs,
            id: `f${String(nextId++).padStart(2, '0')}`,
            impact,
            params,
            scope: kind.scope,
            target,
            type: kind.type
        });
        usedMs += durationMs;
        cursor = Math.max(cursor, atMs) + scaled(random.int(GAP_MIN_MS, GAP_MAX_MS), scale, MIN_GAP_MS);

        return true;
    };

    // Coverage first. Required kinds are anchored at evenly spaced points across the window rather than
    // walked forward from a cursor: with a cursor, whichever kinds the seed happened to order last would
    // be pushed towards the end and quietly dropped, so which faults a run exercised would depend on the
    // seed. Spacing them keeps coverage a property of the scenario instead.
    const required = random.shuffle(applicable);
    const slotMs = Math.max(scenario.chaosMs - SETTLE_MS, 1) / Math.max(required.length, 1);

    for (const [ index, kind ] of required.entries()) {
        place(kind, SETTLE_MS + Math.round(index * slotMs), true);
    }

    // Then fill some of the room that is left, so a longer scenario is genuinely busier rather than just
    // longer — but only up to a fraction of the window's capacity, so quiet periods survive. Bounded by
    // an attempt cap as well, so no seed can loop.
    const fillBudgetMs = scenario.chaosMs * config.faults.maxConcurrent * MAX_FILL_UTILISATION;

    cursor = SETTLE_MS;

    for (let attempts = 0; attempts < 100 && cursor < scenario.chaosMs && applicable.length > 0; attempts++) {
        if (usedMs >= fillBudgetMs) {
            break;
        }

        place(random.pick(applicable), cursor, false);
    }

    faults.sort((a, b) => a.atMs - b.atMs);

    return {
        faults,
        skipped
    };
}

/**
 * Whether a fault kind makes sense for a scenario.
 *
 * @param {IFaultKind} kind - The candidate.
 * @param {IScenarioConfig} scenario - The scenario.
 * @returns {boolean} True when it should be scheduled.
 */
function isApplicable(kind: IFaultKind, scenario: IScenarioConfig): boolean {
    if (!scenario.faultTypes.includes(kind.type)) {
        return false;
    }

    if (config.faults.only.length > 0 && !config.faults.only.includes(kind.type)) {
        return false;
    }

    // In a peer-to-peer conference no media crosses the bridge, so impairing it would assert nothing.
    // That exclusion is what keeps the two participant tier meaningful as a control: when it stays
    // healthy and the three participant tier does not, the bridge is implicated.
    if (kind.scope === 'bridge' && scenario.p2pEnabled) {
        return false;
    }

    return true;
}

/**
 * The greatest number of scheduled faults simultaneously active anywhere in a window.
 *
 * Simultaneity, not pairwise overlap: three faults can each overlap a window without any instant
 * having all three active, and rejecting that would thin out the schedule for no reason. The count can
 * only change where a fault starts, so those points and the window start are the only ones to check.
 *
 * @param {readonly IScheduledFault[]} scheduled - Faults already placed.
 * @param {number} startMs - Window start.
 * @param {number} endMs - Window end, exclusive.
 * @returns {number} The peak count.
 */
function peakActive(scheduled: readonly IScheduledFault[], startMs: number, endMs: number): number {
    const instants = [ startMs ];

    for (const fault of scheduled) {
        if (fault.atMs > startMs && fault.atMs < endMs) {
            instants.push(fault.atMs);
        }
    }

    let peak = 0;

    for (const instant of instants) {
        const active = scheduled.filter(
            fault => fault.atMs <= instant && instant < fault.atMs + fault.durationMs).length;

        peak = Math.max(peak, active);
    }

    return peak;
}

/**
 * Finds the earliest start time that respects the concurrency limit and does not stack a fault on top
 * of an identical one.
 *
 * @param {IScheduledFault[]} scheduled - Faults already placed.
 * @param {number} desiredMs - The preferred start time.
 * @param {number} durationMs - How long the new fault lasts.
 * @param {IFaultKind} kind - The new fault's kind.
 * @param {string} target - The new fault's target.
 * @returns {number | null} The chosen start time, or null when no slot exists.
 */
function earliestStart( // eslint-disable-line max-params
        scheduled: readonly IScheduledFault[],
        desiredMs: number,
        durationMs: number,
        kind: IFaultKind,
        target: string): number | null {
    let candidate = desiredMs;

    // Each iteration moves the candidate past at least one conflicting fault's end, so this cannot run
    // more times than there are scheduled faults. Returning null rather than an unchecked position keeps
    // the caller from placing a fault that violates the limit.
    for (let i = 0; i <= scheduled.length; i++) {
        const windowEnd = candidate + durationMs;
        let firstFreeMs = Number.MAX_SAFE_INTEGER;
        let duplicateEndMs = -1;
        let overlaps = false;

        for (const fault of scheduled) {
            const endMs = fault.atMs + fault.durationMs;

            if (fault.atMs >= windowEnd || candidate >= endMs) {
                continue;
            }

            overlaps = true;
            firstFreeMs = Math.min(firstFreeMs, endMs);

            if (fault.type === kind.type && fault.target === target) {
                duplicateEndMs = Math.max(duplicateEndMs, endMs);
            }
        }

        if (duplicateEndMs < 0 && peakActive(scheduled, candidate, windowEnd) + 1 <= config.faults.maxConcurrent) {
            return candidate;
        }

        // Stacking a fault on an identical one has to clear it completely; being merely too busy only has
        // to wait for the first slot to free up.
        if (duplicateEndMs >= 0) {
            candidate = duplicateEndMs;
        } else if (overlaps) {
            candidate = firstFreeMs;
        } else {
            // Nothing overlaps yet the limit is still exceeded, which can only mean the limit is zero.
            return null;
        }
    }

    return null;
}

/**
 * Chooses how long a fault lasts.
 *
 * @param {IFaultKind} kind - The fault kind.
 * @param {SeededRandom} random - The generator.
 * @param {number} scale - The duration scale to apply.
 * @returns {number} A duration in milliseconds.
 */
function durationFor(kind: IFaultKind, random: SeededRandom, scale: number): number {
    return scaled(unscaledDurationFor(kind, random), scale, MIN_DURATION_MS);
}

/**
 * Chooses how long a fault lasts, before the duration scale is applied.
 *
 * @param {IFaultKind} kind - The fault kind.
 * @param {SeededRandom} random - The generator.
 * @returns {number} A duration in milliseconds.
 */
function unscaledDurationFor(kind: IFaultKind, random: SeededRandom): number {
    switch (kind.type) {
    case 'bandwidth_limit':
    case 'packet_latency':
    case 'packet_loss':
        return random.int(12_000, 20_000);
    case 'cpu_throttle':
        return random.int(15_000, 25_000);

    // A restart is an event, not a state. The window is only how long the harness waits before it
    // starts requiring the conference to have recovered.
    case 'jvb_restart':
        return 5_000;
    case 'nic_down':
        return random.int(6_000, 12_000);
    case 'udp_block':
        return random.int(10_000, 15_000);
    case 'websocket_interrupt':
        return random.int(8_000, 14_000);
    default:
        return 10_000;
    }
}

/**
 * Chooses a fault's severity.
 *
 * The ceilings match the deployment characteristics the suite is specified against: loss up to 15%,
 * added latency up to 500ms, and bandwidth caps low enough to force the video encoder to give ground
 * while leaving room for audio.
 *
 * @param {IFaultKind} kind - The fault kind.
 * @param {SeededRandom} random - The generator.
 * @param {IScenarioConfig} scenario - The scenario, for context-dependent parameters.
 * @returns {FaultParams} The parameters.
 */
function paramsFor(kind: IFaultKind, random: SeededRandom, scenario: IScenarioConfig): FaultParams {
    switch (kind.type) {
    case 'bandwidth_limit':
        // Well below what the configured video resolution wants, but several times what Opus needs,
        // so the correct behaviour is visible: video degrades, audio does not.
        return {
            direction: kind.scope === 'bridge' ? 'downlink' : 'uplink',
            rateKbit: random.int(150, 600)
        };
    case 'cpu_throttle':
        return {
            rate: random.int(4, 8)
        };
    case 'jvb_restart':
        return {
            participants: scenario.participants
        };
    case 'nic_down':
        return {};
    case 'packet_latency':
        return {
            delayMs: random.int(100, 500),
            direction: kind.scope === 'bridge' ? 'downlink' : 'uplink',
            jitterMs: random.int(0, 40)
        };
    case 'packet_loss':
        return {
            direction: kind.scope === 'bridge' ? 'downlink' : 'uplink',
            lossPct: random.int(5, 15)
        };
    case 'udp_block':
        return {
            port: 10_000
        };
    case 'websocket_interrupt':
        return {};
    default:
        return {};
    }
}

/**
 * Chooses what a fault is applied to.
 *
 * @param {IFaultKind} kind - The fault kind.
 * @param {SeededRandom} random - The generator.
 * @param {number} groupCount - How many browser containers exist.
 * @param {readonly string[]} participantNames - The participants.
 * @returns {string} The target.
 */
function targetFor( // eslint-disable-line max-params
        kind: IFaultKind,
        random: SeededRandom,
        groupCount: number,
        participantNames: readonly string[]): string {
    switch (kind.scope) {
    case 'bridge':
        return 'bridge';
    case 'client-group':
        return String(random.int(1, Math.max(groupCount, 1)));
    case 'participant':
        return random.pick(participantNames);
    default:
        return 'bridge';
    }
}

/**
 * Decides how much damage a fault is allowed to do.
 *
 * This is the mechanism that keeps pass and fail objective. Expected degradation is not a violation,
 * and the distinction is drawn per fault: 15% loss must not silence anybody, whereas a blackholed
 * bridge is expected to and is graded on how quickly the conference comes back instead.
 *
 * @param {IFaultKind} kind - The fault kind.
 * @param {FaultParams} params - Its severity.
 * @returns {IImpactBudget} The budget.
 */
function impactFor(kind: IFaultKind, params: FaultParams): IImpactBudget {
    switch (kind.type) {

    // Video is allowed to give way to heavy loss, audio is not: Opus with in-band redundancy is
    // expected to stay intelligible at these rates.
    case 'packet_loss':
        return {
            allowsAudioOutage: false,
            allowsVideoOutage: (typeof params.lossPct === 'number' ? params.lossPct : 0) > 10,
            recoveryBudgetMs: 8_000
        };

    // Half a second of added delay is a quality problem, never an outage.
    case 'packet_latency':
        return {
            allowsAudioOutage: false,
            allowsVideoOutage: false,
            recoveryBudgetMs: 5_000
        };

    // The correct response is for the video encoder to drop resolution and rate. Audio has to fit in
    // whatever is left.
    case 'bandwidth_limit':
        return {
            allowsAudioOutage: false,
            allowsVideoOutage: true,
            recoveryBudgetMs: 10_000
        };

    // Encoding audio is nearly free, so losing it to CPU pressure alone means the client is
    // mismanaging its budget.
    case 'cpu_throttle':
        return {
            allowsAudioOutage: false,
            allowsVideoOutage: true,
            recoveryBudgetMs: 10_000
        };

    // The assertion that matters: a conference is supposed to ride out a signalling interruption with
    // media intact. Nothing is allowed to break here.
    case 'websocket_interrupt':
        return {
            allowsAudioOutage: false,
            allowsVideoOutage: false,
            recoveryBudgetMs: 20_000
        };
    case 'udp_block':
        return {
            allowsAudioOutage: true,
            allowsVideoOutage: true,
            recoveryBudgetMs: 25_000
        };
    case 'nic_down':
        return {
            allowsAudioOutage: true,
            allowsVideoOutage: true,
            recoveryBudgetMs: 20_000
        };

    // Jicofo has to notice, pick a bridge and re-invite everyone, which is the slowest recovery the
    // suite tolerates.
    case 'jvb_restart':
        return {
            allowsAudioOutage: true,
            allowsVideoOutage: true,
            recoveryBudgetMs: 30_000
        };
    default:
        return {
            allowsAudioOutage: false,
            allowsVideoOutage: false,
            recoveryBudgetMs: 10_000
        };
    }
}
