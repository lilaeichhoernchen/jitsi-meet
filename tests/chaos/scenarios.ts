import { ALL_FAULT_TYPES } from './faults/registry';
import { IScenarioConfig } from './types';

/**
 * The conference sizes the suite is specified against.
 *
 * Two participants is not just the smallest case, it is the control. A two-person conference runs
 * peer-to-peer and never touches the bridge, so a run in which it stays healthy while a larger one does
 * not is conclusive about where the problem is. That is why `p2pEnabled` is true only here, and why
 * bridge faults are skipped for this tier rather than being forced on it.
 *
 * From three participants up, media must cross the bridge, and every fault type applies.
 *
 * Only a subset of senders publishes in the larger tiers. Twenty-five simultaneous encoders would make
 * the test host the bottleneck, and a result that reflects the host rather than the deployment is
 * worse than no result. Receivers still subscribe to every sender and are graded on the receive path,
 * which is the shape of a real large meeting anyway.
 */
export const SCENARIOS: IScenarioConfig[] = [
    {
        baselineMs: 20_000,
        chaosMs: 150_000,
        channelLastN: -1,
        description: 'Two participants, peer-to-peer. The control case: no media crosses the bridge.',
        faultTypes: ALL_FAULT_TYPES,
        id: 'tier-02',
        p2pEnabled: true,
        participants: 2,
        recoveryMs: 25_000,
        senders: 2
    },
    {
        baselineMs: 20_000,
        chaosMs: 200_000,
        channelLastN: -1,
        description: 'Three participants through the bridge. The smallest conference that needs it.',
        faultTypes: ALL_FAULT_TYPES,
        id: 'tier-03',
        p2pEnabled: false,
        participants: 3,
        recoveryMs: 25_000,
        senders: 3
    },
    {
        baselineMs: 25_000,
        chaosMs: 200_000,
        channelLastN: -1,
        description: 'Ten participants, three of them sending. A meeting-shaped conference.',
        faultTypes: ALL_FAULT_TYPES,
        id: 'tier-10',
        p2pEnabled: false,
        participants: 10,
        recoveryMs: 30_000,
        senders: 3
    },
    {
        baselineMs: 30_000,
        chaosMs: 240_000,
        channelLastN: -1,
        description: 'Twenty-five participants, four of them sending. Excluded from the default tier '
            + 'set: it needs roughly ten cores and thirteen gigabytes of memory. Run it explicitly '
            + 'with --tiers 25 on a machine that can take it.',
        faultTypes: ALL_FAULT_TYPES,
        id: 'tier-25',
        p2pEnabled: false,
        participants: 25,
        recoveryMs: 35_000,
        senders: 4
    }
];

/**
 * Resolves the requested participant counts to scenarios.
 *
 * @param {readonly string[]} tiers - Participant counts as strings, for example ['2', '3', '10'].
 * @returns {IScenarioConfig[]} The scenarios, smallest first.
 */
export function scenariosFor(tiers: readonly string[]): IScenarioConfig[] {
    const wanted = tiers.map(tier => {
        const count = Number.parseInt(tier, 10);

        if (!Number.isInteger(count)) {
            throw new Error(`"${tier}" is not a participant count`);
        }

        return count;
    });
    const resolved = wanted.map(count => {
        const scenario = SCENARIOS.find(candidate => candidate.participants === count);

        if (!scenario) {
            throw new Error(
                `No scenario is defined for ${count} participants. Available: `
                + `${SCENARIOS.map(s => s.participants).join(', ')}.`);
        }

        return scenario;
    });

    return resolved.sort((a, b) => a.participants - b.participants);
}

/**
 * Returns a copy of a scenario with its phase durations scaled.
 *
 * Used by `--duration-scale` so a smoke run can cover the same faults in less time without a second
 * set of scenario definitions drifting out of step with this one.
 *
 * @param {IScenarioConfig} scenario - The scenario to scale.
 * @param {number} factor - The multiplier.
 * @returns {IScenarioConfig} The scaled scenario.
 */
export function scaleDurations(scenario: IScenarioConfig, factor: number): IScenarioConfig {
    if (factor === 1) {
        return scenario;
    }

    // Floors keep a very small factor from producing a phase too short to hold a single fault or to
    // establish media at all.
    return {
        ...scenario,
        baselineMs: Math.max(Math.round(scenario.baselineMs * factor), 10_000),
        chaosMs: Math.max(Math.round(scenario.chaosMs * factor), 30_000),
        recoveryMs: Math.max(Math.round(scenario.recoveryMs * factor), 15_000)
    };
}
