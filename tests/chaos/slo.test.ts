import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { IHealthPoint, IParticipantHealth } from './analysis/health';
import { aFault, aParticipant, aPhases } from './fixtures';
import { evaluateSlos, hasBlockingFailure, summariseSlos } from './slo';
import { IFaultExecution, IOutage, IParticipantReport, ISloResult } from './types';

/**
 * A health timeline in which every point is healthy or unhealthy alike.
 *
 * @param {string} participant - The participant name.
 * @param {boolean} ok - Whether the points report usable media.
 * @param {object} range - Which one-second marks to cover.
 * @returns {IParticipantHealth} The timeline.
 */
function timeline(
        participant: string,
        ok: boolean,
        range: { fromSeconds: number; toSeconds: number; }): IParticipantHealth {
    const points: IHealthPoint[] = [];

    for (let second = range.fromSeconds; second <= range.toSeconds; second++) {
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
        firstHealthyMs: ok ? range.fromSeconds * 1_000 : null,
        participant,
        points,
        role: 'sender'
    };
}

/**
 * A health timeline in which the listed one-second marks are unhealthy and the rest are healthy.
 *
 * @param {string} participant - The participant name.
 * @param {readonly number[]} badSeconds - Which marks are unhealthy.
 * @param {number} toSeconds - How long the timeline runs.
 * @returns {IParticipantHealth} The timeline.
 */
function mixedTimeline(
        participant: string,
        badSeconds: readonly number[],
        toSeconds = 60): IParticipantHealth {
    const healthy = timeline(participant, true, {
        fromSeconds: 1,
        toSeconds
    });
    const points = healthy.points.map(point => badSeconds.includes(point.tMs / 1_000)
        ? {
            ...point,
            audioOk: false,
            videoOk: false
        }
        : point);

    return {
        ...healthy,
        firstHealthyMs: points.find(point => point.audioOk && point.videoOk)?.tMs ?? null,
        points
    };
}

/**
 * Finds one objective's result.
 *
 * @param {readonly ISloResult[]} results - The results.
 * @param {string} id - The objective id.
 * @returns {ISloResult} The result.
 */
function slo(results: readonly ISloResult[], id: string): ISloResult {
    const found = results.find(result => result.id === id);

    assert.ok(found, `no objective called ${id}`);

    return found;
}

/**
 * Grades a scenario.
 *
 * @param {object} input - Participants, health, faults and interruptions.
 * @returns {ISloResult[]} The results.
 */
function grade(input: {
    faults?: IFaultExecution[];
    health?: IParticipantHealth[];
    outages?: IOutage[];
    participants?: IParticipantReport[];
    undiagnosedOutageIds?: string[];
}): ISloResult[] {
    const health = input.health ?? [ timeline('p01', true, {
        fromSeconds: 1,
        toSeconds: 170
    }) ];

    return evaluateSlos({
        faults: input.faults ?? [],
        healthByParticipant: new Map(health.map(entry => [ entry.participant, entry ])),
        outages: input.outages ?? [],
        participants: input.participants ?? [ aParticipant('p01') ],
        phases: aPhases(),
        undiagnosedOutageIds: input.undiagnosedOutageIds ?? []
    });
}

describe('evaluateSlos', () => {
    it('passes a clean scenario', () => {
        const results = grade({});

        assert.equal(hasBlockingFailure(results), false);
        assert.equal(slo(results, 'join.success').outcome, 'pass');
        assert.equal(slo(results, 'steady.audio.availability').actual, 1);
        assert.equal(slo(results, 'end.allHealthy').outcome, 'pass');
    });

    it('fails when a participant never joined, and names it', () => {
        const results = grade({
            participants: [
                aParticipant('p01'),
                aParticipant('p02', {
                    failure: 'timed out',
                    joinedAtMs: null,
                    mediaEstablishedAtMs: null
                })
            ]
        });
        const result = slo(results, 'join.success');

        assert.equal(result.outcome, 'fail');
        assert.equal(result.actual, 0.5);
        assert.match(result.detail ?? '', /p02/);
        assert.equal(hasBlockingFailure(results), true);
    });

    it('measures establishment as the time from joining to having media', () => {
        const results = grade({
            participants: [ aParticipant('p01', {
                joinedAtMs: 2_000,
                mediaEstablishedAtMs: 9_000
            }) ]
        });

        assert.equal(slo(results, 'media.establish.p95').actual, 7_000);
    });

    it('counts an interruption beyond its budget as a violation', () => {
        const results = grade({
            outages: [ {
                activeFaultIds: [],
                durationMs: 6_000,
                endMs: 46_000,
                id: 'test-p01-audio-1',
                mediaKind: 'audio',
                overBudget: true,
                participant: 'p01',
                recoveryMs: null,
                startMs: 40_000
            } ]
        });
        const result = slo(results, 'outage.withinBudget');

        assert.equal(result.actual, 1);
        assert.equal(result.outcome, 'fail');
        assert.equal(hasBlockingFailure(results), true);
    });

    it('does not count an interruption that stayed within its budget', () => {
        const results = grade({
            outages: [ {
                activeFaultIds: [ 'f01' ],
                durationMs: 6_000,
                endMs: 46_000,
                id: 'test-p01-audio-1',
                mediaKind: 'audio',
                overBudget: false,
                participant: 'p01',
                recoveryMs: 2_000,
                startMs: 40_000
            } ]
        });

        assert.equal(slo(results, 'outage.withinBudget').outcome, 'pass');
        assert.equal(hasBlockingFailure(results), false);
    });

    it('excludes moments a permitting fault was active from availability', () => {
        // The bridge was blackholed for the whole window, which it was allowed to do. Grading the
        // participant on that stretch would measure the fault rather than the deployment.
        const results = grade({
            faults: [ aFault({
                healedAtMs: 200_000,
                impact: {
                    allowsAudioOutage: true,
                    allowsVideoOutage: true,
                    recoveryBudgetMs: 25_000
                },
                injectedAtMs: 0,
                type: 'udp_block'
            }) ],
            health: [ timeline('p01', false, {
                fromSeconds: 1,
                toSeconds: 170
            }) ]
        });

        assert.equal(slo(results, 'steady.audio.availability').outcome, 'skipped',
            'every moment was inside a fault window, so there is no steady state to measure');
        assert.equal(slo(results, 'fault.audio.availability').outcome, 'skipped',
            'and the only active fault was permitted to interrupt audio');
    });

    it('does not count ramp-up just after establishment against steady state', () => {
        // A key frame wait or a bandwidth ramp a few seconds into a call is normal WebRTC behaviour, and
        // how long establishment takes is already graded by media.establish.p95. Counting it here too
        // would mark every run down for behaving correctly.
        const settling = grade({ health: [ mixedTimeline('p01', [ 3, 4 ]) ] });
        const later = grade({ health: [ mixedTimeline('p01', [ 30, 31 ]) ] });

        assert.equal(slo(settling, 'steady.video.availability').actual, 1, 'the ramp-up is excluded');
        assert.ok(
            (slo(later, 'steady.video.availability').actual ?? 1) < 1,
            'the same wobble later in the scenario is still counted');
    });

    it('does not count recovery just after a fault heals against steady state', () => {
        const fault = aFault({
            healedAtMs: 28_000,
            impact: {
                allowsAudioOutage: true,
                allowsVideoOutage: true,
                recoveryBudgetMs: 10_000
            },
            injectedAtMs: 20_000
        });
        const withFault = grade({
            faults: [ fault ],
            health: [ mixedTimeline('p01', [ 30, 31 ]) ]
        });

        assert.equal(
            slo(withFault, 'steady.audio.availability').actual,
            1,
            'the recovery window belongs to recovery.audio.p95, not to steady state');
    });

    it('holds a fault that was not permitted to interrupt audio to account', () => {
        const results = grade({
            faults: [ aFault({
                healedAtMs: 200_000,
                impact: {
                    allowsAudioOutage: false,
                    allowsVideoOutage: false,
                    recoveryBudgetMs: 8_000
                },
                injectedAtMs: 0,
                type: 'packet_loss'
            }) ],
            health: [ timeline('p01', false, {
                fromSeconds: 1,
                toSeconds: 170
            }) ]
        });
        const result = slo(results, 'fault.audio.availability');

        assert.equal(result.actual, 0);
        assert.equal(result.outcome, 'fail');
    });

    it('fails when a participant is still unhealthy at the end', () => {
        const results = grade({
            health: [ timeline('p01', false, {
                fromSeconds: 100,
                toSeconds: 170
            }) ]
        });
        const result = slo(results, 'end.allHealthy');

        assert.equal(result.actual, 0);
        assert.equal(result.outcome, 'fail');
        assert.match(result.detail ?? '', /p01/);
    });

    it('treats an unattributed interruption as a warning, not a failure', () => {
        // A signature the rules do not recognise is a gap in the rule set rather than a defect in the
        // deployment, and it should not fail somebody's pull request.
        const outage: IOutage = {
            activeFaultIds: [],
            durationMs: 6_000,
            endMs: 46_000,
            id: 'test-p01-audio-1',
            mediaKind: 'audio',
            overBudget: false,
            participant: 'p01',
            recoveryMs: null,
            startMs: 40_000
        };
        const results = grade({
            outages: [ outage ],
            undiagnosedOutageIds: [ outage.id ]
        });
        const result = slo(results, 'diagnosis.coverage');

        assert.equal(result.outcome, 'fail');
        assert.equal(result.severity, 'warn');
        assert.equal(hasBlockingFailure(results), false, 'a warning does not fail the run');
    });

    it('warns about a sampling gap that no fault explains', () => {
        const results = grade({
            participants: [ aParticipant('p01', {
                probeGaps: [ {
                    endMs: 12_000,
                    expected: false,
                    reason: 'connection refused',
                    startMs: 10_000
                } ]
            }) ]
        });
        const result = slo(results, 'probe.unexplainedGaps');

        assert.equal(result.actual, 1);
        assert.equal(result.severity, 'warn');
        assert.match(result.detail ?? '', /connection refused/);
    });

    it('does not warn about a sampling gap a fault explains', () => {
        const results = grade({
            participants: [ aParticipant('p01', {
                probeGaps: [ {
                    endMs: 12_000,
                    expected: true,
                    reason: 'nic_down (f01) is active',
                    startMs: 10_000
                } ]
            }) ]
        });

        assert.equal(slo(results, 'probe.unexplainedGaps').outcome, 'pass');
    });

    it('reports an objective as skipped when there was nothing to measure', () => {
        const results = grade({ outages: [] });

        assert.equal(slo(results, 'recovery.audio.p95').outcome, 'skipped');
        assert.equal(slo(results, 'recovery.audio.p95').actual, null);
    });
});

describe('summariseSlos', () => {
    it('counts outcomes by severity', () => {
        const results = grade({
            participants: [
                aParticipant('p01'),
                aParticipant('p02', {
                    joinedAtMs: null,
                    mediaEstablishedAtMs: null
                })
            ]
        });
        const summary = summariseSlos(results);

        assert.equal(summary.errors >= 1, true);
        assert.equal(
            summary.errors + summary.passed + summary.skipped + summary.warnings,
            results.length,
            'every objective is accounted for exactly once');
    });
});
