import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { aFault } from '../fixtures';
import { IFaultExecution } from '../types';

import { IHealthPoint, IParticipantHealth } from './health';
import { OUTAGE_MIN_POINTS, findOutages } from './outages';

/**
 * A health timeline in which the listed instants are unhealthy and every other second is healthy.
 *
 * @param {readonly number[]} badSeconds - Which one-second marks are unhealthy.
 * @param {number} totalSeconds - How long the timeline runs.
 * @returns {IParticipantHealth} The timeline.
 */
function timeline(badSeconds: readonly number[], totalSeconds = 20): IParticipantHealth {
    const points: IHealthPoint[] = [];

    for (let second = 1; second <= totalSeconds; second++) {
        const ok = !badSeconds.includes(second);

        points.push({
            audioOk: ok,
            expectedAudioStreams: 1,
            expectedVideoStreams: 1,
            iceConnectionState: ok ? 'connected' : 'disconnected',
            p2pActive: false,
            peakAudioPacketsPerSecond: ok ? 50 : 0,
            peakVideoFramesPerSecond: ok ? 30 : 0,
            sendAudioOk: true,
            sendVideoOk: true,
            signallingConnected: true,
            tMs: second * 1_000,
            usableAudioStreams: ok ? 1 : 0,
            usableVideoStreams: ok ? 1 : 0,
            videoOk: ok
        });
    }

    return {
        firstHealthyMs: 1_000,
        participant: 'p01',
        points,
        role: 'sender'
    };
}

describe('findOutages', () => {
    it('ignores a run shorter than the debounce threshold', () => {
        const outages = findOutages(timeline([ 5, 6 ]), [], 'test');

        assert.equal(OUTAGE_MIN_POINTS, 3, 'the debounce threshold this test relies on');
        assert.deepEqual(outages, [], 'two bad seconds is noise, not an interruption');
    });

    it('records a run at the debounce threshold', () => {
        const outages = findOutages(timeline([ 5, 6, 7 ]), [], 'test');

        // Audio and video degrade together in this timeline, so both are reported.
        assert.equal(outages.length, 2);
        assert.equal(outages[0].startMs, 5_000);
        assert.equal(outages[0].endMs, 8_000, 'ends at the first healthy sample');
        assert.deepEqual(outages.map(outage => outage.mediaKind).sort(), [ 'audio', 'video' ]);
    });

    it('reports an interruption that never ended, with a null end', () => {
        const outages = findOutages(timeline([ 18, 19, 20 ]), [], 'test');

        assert.equal(outages.length, 2);
        assert.equal(outages[0].endMs, null);
        assert.equal(outages[0].overBudget, true, 'media that never returned is always a violation');
    });

    it('treats any interruption with no fault active as a violation', () => {
        const outages = findOutages(timeline([ 5, 6, 7 ]), [], 'test');

        assert.ok(outages.every(outage => outage.overBudget));
        assert.deepEqual(outages[0].activeFaultIds, []);
    });

    it('accepts an interruption a fault was permitted to cause', () => {
        const fault = aFault({
            healedAtMs: 8_000,
            impact: {
                allowsAudioOutage: true,
                allowsVideoOutage: true,
                recoveryBudgetMs: 20_000
            },
            injectedAtMs: 4_000
        });
        const outages = findOutages(timeline([ 5, 6, 7 ]), [ fault ], 'test');

        assert.deepEqual(outages[0].activeFaultIds, [ 'f01' ]);
        assert.equal(outages[0].overBudget, false, 'inside the fault and inside its recovery budget');
    });

    it('rejects an interruption a fault was not permitted to cause', () => {
        // This is the assertion that makes 15% packet loss meaningful: the fault was active, but it was
        // never allowed to silence anybody.
        const fault = aFault({
            healedAtMs: 8_000,
            impact: {
                allowsAudioOutage: false,
                allowsVideoOutage: false,
                recoveryBudgetMs: 8_000
            },
            injectedAtMs: 4_000,
            type: 'packet_loss'
        });
        const outages = findOutages(timeline([ 5, 6, 7 ]), [ fault ], 'test');

        assert.ok(outages.every(outage => outage.overBudget));
    });

    it('rejects an interruption that outlasts the recovery budget', () => {
        const fault = aFault({
            healedAtMs: 6_000,
            impact: {
                allowsAudioOutage: true,
                allowsVideoOutage: true,
                recoveryBudgetMs: 2_000
            },
            injectedAtMs: 4_000
        });

        // Media returns at 12s, which is 6s after healing and so beyond the 2s budget.
        const outages = findOutages(timeline([ 5, 6, 7, 8, 9, 10, 11 ]), [ fault ], 'test');

        assert.equal(outages[0].recoveryMs, 6_000);
        assert.equal(outages[0].overBudget, true);
    });

    it('does not report a recovery time for media that returned before the fault was withdrawn', () => {
        const fault = aFault({
            healedAtMs: 15_000,
            impact: {
                allowsAudioOutage: true,
                allowsVideoOutage: true,
                recoveryBudgetMs: 20_000
            },
            injectedAtMs: 4_000
        });
        const outages = findOutages(timeline([ 5, 6, 7 ]), [ fault ], 'test');

        assert.equal(outages[0].recoveryMs, null, 'the conference adapted rather than recovered');
    });

    it('treats a fault that was never healed as still active', () => {
        const fault: IFaultExecution = aFault({
            healedAtMs: null,
            injectedAtMs: 4_000,
            status: 'injected'
        });
        const outages = findOutages(timeline([ 5, 6, 7 ]), [ fault ], 'test');

        assert.deepEqual(outages[0].activeFaultIds, [ 'f01' ], 'a fault that failed to heal never stopped');
    });

    it('does not associate a fault that had already been healed', () => {
        const fault = aFault({
            healedAtMs: 3_000,
            injectedAtMs: 1_000
        });
        const outages = findOutages(timeline([ 10, 11, 12 ]), [ fault ], 'test');

        assert.deepEqual(outages[0].activeFaultIds, []);
    });

    it('gives every interruption a distinct, traceable id', () => {
        const outages = findOutages(timeline([ 4, 5, 6, 12, 13, 14 ]), [], 'tier-03');
        const ids = outages.map(outage => outage.id);

        assert.equal(new Set(ids).size, ids.length, 'ids are unique');
        assert.ok(ids.every(id => id.startsWith('tier-03-p01-')), `ids name their scenario: ${ids[0]}`);
    });
});
