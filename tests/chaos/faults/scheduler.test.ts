import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { config } from '../config';
import { aScenario } from '../fixtures';
import { SCENARIOS } from '../scenarios';
import { IScheduledFault } from '../types';

import { createFault } from './registry';
import { IScheduleInputs, buildSchedule } from './scheduler';

/**
 * Schedule inputs for a three-participant scenario in one browser container.
 *
 * @param {Partial<IScheduleInputs>} overrides - Fields to change.
 * @returns {IScheduleInputs} The inputs.
 */
function inputs(overrides: Partial<IScheduleInputs> = {}): IScheduleInputs {
    return {
        groupCount: 1,
        participantNames: [ 'p01', 'p02', 'p03' ],
        scenario: aScenario(),
        seed: 1,
        ...overrides
    };
}

/**
 * The greatest number of faults active at the same instant.
 *
 * Counted by sweeping the instants where a fault starts, since the count can only change there. This
 * is simultaneity rather than pairwise overlap: three faults can each overlap a fourth without any
 * instant having three of them active at once.
 *
 * @param {readonly IScheduledFault[]} faults - The schedule.
 * @returns {number} The peak concurrency.
 */
function peakConcurrency(faults: readonly IScheduledFault[]): number {
    let peak = 0;

    for (const instant of faults.map(fault => fault.atMs)) {
        const active = faults.filter(
            fault => fault.atMs <= instant && instant < fault.atMs + fault.durationMs).length;

        peak = Math.max(peak, active);
    }

    return peak;
}

describe('buildSchedule', () => {
    it('produces the same schedule for the same seed', () => {
        const first = buildSchedule(inputs({ seed: 42 }));
        const second = buildSchedule(inputs({ seed: 42 }));

        assert.deepEqual(second, first, 'a report plus its seed is a complete recipe for the run');
    });

    it('produces a different schedule for a different seed', () => {
        const first = buildSchedule(inputs({ seed: 1 }));
        const second = buildSchedule(inputs({ seed: 2 }));

        assert.notDeepEqual(second.faults, first.faults);
    });

    it('exercises every applicable fault type in every shipped scenario, whatever the seed', () => {
        // Coverage has to be a property of the scenario rather than of the seed: a run that quietly
        // stopped testing the bridge would look identical to one that tested it and passed.
        for (const scenario of SCENARIOS) {
            for (const seed of [ 1, 2, 7, 99, 12_345 ]) {
                const names = Array.from(
                    { length: scenario.participants },
                    (_, index) => `p${String(index + 1).padStart(2, '0')}`);
                const { faults, skipped } = buildSchedule({
                    groupCount: Math.max(Math.ceil(scenario.participants / 5), 1),
                    participantNames: names,
                    scenario,
                    seed
                });
                const scheduled = new Set(faults.map(fault => fault.type));
                const expected = scenario.p2pEnabled

                    // A peer-to-peer conference never uses the bridge, so bridge-only faults do not apply.
                    ? scenario.faultTypes.filter(type => type !== 'udp_block' && type !== 'jvb_restart')
                    : scenario.faultTypes;

                assert.deepEqual(skipped, [], `${scenario.id} seed ${seed} left something out`);

                for (const type of expected) {
                    assert.ok(scheduled.has(type), `${scenario.id} seed ${seed}: ${type} was never scheduled`);
                }
            }
        }
    });

    it('covers both impairment directions by applying them at both ends', () => {
        const { faults } = buildSchedule(inputs());
        const loss = faults.filter(fault => fault.type === 'packet_loss');

        assert.ok(loss.some(fault => fault.scope === 'client-group'), 'a client uplink is impaired');
        assert.ok(loss.some(fault => fault.scope === 'bridge'), 'the bridge downlink is impaired');
    });

    it('never targets the bridge in a peer-to-peer scenario', () => {
        // Impairing the bridge would assert nothing about a conference that does not use it, and it is
        // this exclusion that keeps the two participant tier usable as a control.
        const { faults } = buildSchedule(inputs({
            participantNames: [ 'p01', 'p02' ],
            scenario: aScenario({
                p2pEnabled: true,
                participants: 2,
                senders: 2
            })
        }));

        assert.equal(faults.length > 0, true, 'client-side faults still run');
        assert.deepEqual(faults.filter(fault => fault.scope === 'bridge'), []);
    });

    it('respects the concurrency limit, so an interruption stays attributable', () => {
        const { faults } = buildSchedule(inputs());

        assert.ok(
            peakConcurrency(faults) <= config.faults.maxConcurrent,
            `peak concurrency ${peakConcurrency(faults)} exceeds ${config.faults.maxConcurrent}`);
    });

    it('never overlaps two identical faults on the same target', () => {
        const { faults } = buildSchedule(inputs());

        for (const fault of faults) {
            const twins = faults.filter(other => other.id !== fault.id
                && other.type === fault.type
                && other.target === fault.target
                && other.atMs < fault.atMs + fault.durationMs
                && fault.atMs < other.atMs + other.durationMs);

            assert.deepEqual(twins, [], `${fault.id} overlaps an identical fault`);
        }
    });

    it('keeps every fault inside the chaos window', () => {
        const scenario = aScenario();
        const { faults } = buildSchedule(inputs({ scenario }));

        for (const fault of faults) {
            assert.ok(
                fault.atMs + fault.durationMs <= scenario.chaosMs,
                `${fault.id} runs past the end of the chaos window`);
        }
    });

    it('leaves room for the conference to recover before the scenario ends', () => {
        // Without this, a bridge restart could be scheduled near the end of the chaos phase and its
        // recovery budget would run past the end of the recovery phase, failing the run for a reason
        // that says nothing about the deployment.
        const scenario = aScenario();
        const { faults } = buildSchedule(inputs({ scenario }));
        const deadline = scenario.chaosMs + scenario.recoveryMs;

        for (const fault of faults) {
            assert.ok(
                fault.atMs + fault.durationMs + fault.impact.recoveryBudgetMs <= deadline,
                `${fault.id} (${fault.type}) leaves no room to recover before the scenario ends`);
        }
    });

    it('scales fault durations and gaps with the duration scale, keeping density constant', () => {
        // A shortened run must be a proportionally smaller version of the full one. Scaling only the
        // window would cram the same faults into less time and put the conference under near-continuous
        // disruption, which is a different test rather than a quicker one.
        const full = buildSchedule(inputs({ scenario: aScenario() }));
        const half = buildSchedule(inputs({
            durationScale: 0.5,
            scenario: {
                ...aScenario(),
                chaosMs: aScenario().chaosMs / 2,
                recoveryMs: aScenario().recoveryMs / 2
            }
        }));
        const busy = (schedule: { faults: IScheduledFault[]; }, windowMs: number) =>
            schedule.faults.reduce((sum, fault) => sum + fault.durationMs, 0) / windowMs;

        assert.ok(half.faults.length > 0, 'the shortened run still schedules faults');
        assert.ok(
            busy(half, aScenario().chaosMs / 2) < busy(full, aScenario().chaosMs) * 1.4,
            `density ${busy(half, aScenario().chaosMs / 2).toFixed(2)} is far above the full run's `
            + `${busy(full, aScenario().chaosMs).toFixed(2)}`);
    });

    it('reports what it could not fit rather than dropping it silently', () => {
        const { faults, skipped } = buildSchedule(inputs({
            scenario: aScenario({
                // Far too short for the slower faults and their recovery budgets.
                chaosMs: 30_000,
                recoveryMs: 15_000
            })
        }));

        assert.ok(skipped.length > 0, 'a cramped window leaves something out');
        assert.ok(
            skipped.every(reason => /does not fit|no free slot/.test(reason)),
            `every omission says why: ${skipped.join(' | ')}`);
        assert.ok(faults.length > 0, 'and what does fit is still scheduled');
    });

    it('keeps severities within the bounds the suite is specified against', () => {
        for (const seed of [ 1, 7, 99, 12_345 ]) {
            for (const fault of buildSchedule(inputs({ seed })).faults) {
                if (fault.type === 'packet_loss') {
                    assert.ok(
                        Number(fault.params.lossPct) <= 15,
                        `loss of ${fault.params.lossPct}% exceeds the 15% ceiling`);
                }
                if (fault.type === 'packet_latency') {
                    assert.ok(
                        Number(fault.params.delayMs) <= 500,
                        `added latency of ${fault.params.delayMs}ms exceeds the 500ms ceiling`);
                }
            }
        }
    });

    it('targets only participants and groups that exist', () => {
        const { faults } = buildSchedule(inputs({
            groupCount: 2,
            participantNames: [ 'p01', 'p02', 'p03' ]
        }));

        for (const fault of faults) {
            if (fault.scope === 'participant') {
                assert.ok([ 'p01', 'p02', 'p03' ].includes(fault.target), `unknown participant ${fault.target}`);
            } else if (fault.scope === 'client-group') {
                assert.ok([ '1', '2' ].includes(fault.target), `unknown client group ${fault.target}`);
            } else {
                assert.equal(fault.target, 'bridge');
            }
        }
    });

    it('produces faults the registry can build and describe', () => {
        for (const spec of buildSchedule(inputs()).faults) {
            const fault = createFault(spec);

            assert.equal(typeof fault.describe(), 'string');
            assert.ok(fault.describe().length > 0, `${spec.type} has no description`);
        }
    });

    it('marks only the network interface fault as breaking the control channel', () => {
        for (const spec of buildSchedule(inputs()).faults) {
            assert.equal(
                createFault(spec).breaksControlChannel,
                spec.type === 'nic_down',
                `${spec.type} disagrees about breaking the control channel`);
        }
    });
});
