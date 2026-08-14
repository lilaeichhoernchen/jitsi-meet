import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
    aSample,
    aScenario,
    healthySamples,
    inboundAudio,
    inboundVideo,
    outbound
} from '../fixtures';

import { THRESHOLDS, buildHealthTimeline, expectedRemoteStreams } from './health';

describe('expectedRemoteStreams', () => {
    it('excludes the participant itself when it is a sender', () => {
        assert.deepEqual(
            expectedRemoteStreams('sender', aScenario({ senders: 3 })),
            {
                audio: 2,
                video: 2
            });
    });

    it('counts every sender for a receiver, which publishes nothing itself', () => {
        assert.deepEqual(
            expectedRemoteStreams('receiver', aScenario({ senders: 3 })),
            {
                audio: 3,
                video: 3
            });
    });

    it('caps expected video at channelLastN so a capped subscription is not a failure', () => {
        assert.deepEqual(
            expectedRemoteStreams('receiver', aScenario({
                channelLastN: 2,
                senders: 5
            })),
            {
                audio: 5,
                video: 2
            });
    });
});

describe('buildHealthTimeline', () => {
    it('reports healthy audio and video for clean samples', () => {
        const health = buildHealthTimeline({
            name: 'p01',
            role: 'sender',
            samples: healthySamples(4),
            scenario: aScenario({ senders: 2 })
        });

        assert.equal(health.points.length, 3, 'three consecutive pairs yield three points');
        assert.ok(health.points.every(point => point.audioOk), 'audio usable throughout');
        assert.ok(health.points.every(point => point.videoOk), 'video usable throughout');
        assert.equal(health.firstHealthyMs, 2_000);
    });

    it('derives rates from pairs of samples, so a single sample yields no verdict', () => {
        const health = buildHealthTimeline({
            name: 'p01',
            role: 'sender',
            samples: [ aSample(1_000) ],
            scenario: aScenario({ senders: 2 })
        });

        assert.equal(health.points.length, 0);
        assert.equal(health.firstHealthyMs, null);
    });

    it('does not derive a rate across a gap longer than the sample-gap limit', () => {
        const far = THRESHOLDS.maxSampleGapMs + 2_000;
        const health = buildHealthTimeline({
            name: 'p01',
            role: 'sender',
            samples: [ aSample(1_000), aSample(1_000 + far) ],
            scenario: aScenario({ senders: 2 })
        });

        assert.equal(health.points.length, 0, 'averaging across the gap would invent a measurement');
    });

    it('treats a stalled packet counter as unusable audio', () => {
        // The second sample repeats the first sample's audio counters: bytes have been received in the
        // past, but nothing arrived during this interval.
        const samples = [
            aSample(1_000),
            aSample(2_000, {
                inbound: [ inboundAudio(1, 1), inboundVideo(2, 2) ],
                outbound: [ outbound(10, 'audio', 2), outbound(11, 'video', 2) ]
            })
        ];
        const health = buildHealthTimeline({
            name: 'p01',
            role: 'sender',
            samples,
            scenario: aScenario({ senders: 2 })
        });

        assert.equal(health.points.length, 1);
        assert.equal(health.points[0].audioOk, false);
        assert.equal(health.points[0].videoOk, true, 'video was unaffected');
    });

    it('treats audio that arrives as mostly concealment as unusable', () => {
        // Packets are arriving at full rate, so a byte or packet counter alone would call this healthy.
        // Almost all of the signal is being manufactured by the jitter buffer, so it is not.
        const samples = [
            aSample(1_000),
            aSample(2_000, {
                inbound: [
                    inboundAudio(1, 2, { concealedSamples: 45_000 }),
                    inboundVideo(2, 2)
                ],
                outbound: [ outbound(10, 'audio', 2), outbound(11, 'video', 2) ]
            })
        ];
        const health = buildHealthTimeline({
            name: 'p01',
            role: 'sender',
            samples,
            scenario: aScenario({ senders: 2 })
        });

        assert.ok(health.points[0].peakAudioPacketsPerSecond >= THRESHOLDS.minAudioPacketsPerSecond,
            'the packet rate on its own looks fine');
        assert.equal(health.points[0].audioOk, false, 'but the stream is concealment, not speech');
    });

    it('treats video frozen for most of the window as unusable', () => {
        // The frame counter advances enough to satisfy the rate threshold on average, while most of the
        // interval was spent frozen.
        const samples = [
            aSample(1_000),
            aSample(2_000, {
                inbound: [
                    inboundAudio(1, 2),
                    inboundVideo(2, 2, { freezeDurationSec: 0.8 })
                ],
                outbound: [ outbound(10, 'audio', 2), outbound(11, 'video', 2) ]
            })
        ];
        const health = buildHealthTimeline({
            name: 'p01',
            role: 'sender',
            samples,
            scenario: aScenario({ senders: 2 })
        });

        assert.equal(health.points[0].videoOk, false);
        assert.equal(health.points[0].audioOk, true, 'audio was unaffected');
    });

    it('fails a sender that is not publishing', () => {
        const samples = [
            aSample(1_000),
            aSample(2_000, {
                inbound: [ inboundAudio(1, 2), inboundVideo(2, 2) ],

                // Outbound counters do not advance: the participant has stopped sending.
                outbound: [ outbound(10, 'audio', 1), outbound(11, 'video', 1) ]
            })
        ];
        const health = buildHealthTimeline({
            name: 'p01',
            role: 'sender',
            samples,
            scenario: aScenario({ senders: 2 })
        });

        assert.equal(health.points[0].sendAudioOk, false);
        assert.equal(health.points[0].audioOk, false);
    });

    it('does not hold the send path against a receiver, which publishes nothing by design', () => {
        const samples = [
            aSample(1_000, { outbound: [] }),
            aSample(2_000, {
                inbound: [ inboundAudio(1, 2), inboundVideo(2, 2) ],
                outbound: []
            })
        ];
        const health = buildHealthTimeline({
            name: 'p05',
            role: 'receiver',
            samples,

            // One sender, and the receiver is not it, so it expects one of each stream.
            scenario: aScenario({ senders: 1 })
        });

        assert.equal(health.points[0].sendAudioOk, true);
        assert.equal(health.points[0].audioOk, true);
        assert.equal(health.points[0].videoOk, true);
    });

    it('fails a participant that is missing a stream it should be receiving', () => {
        const samples = [
            aSample(1_000),
            aSample(2_000, {
                // Only one remote sender's audio, where two are expected.
                inbound: [ inboundAudio(1, 2), inboundVideo(2, 2) ],
                outbound: [ outbound(10, 'audio', 2), outbound(11, 'video', 2) ]
            })
        ];
        const health = buildHealthTimeline({
            name: 'p01',
            role: 'sender',
            samples,
            scenario: aScenario({ senders: 3 })
        });

        assert.equal(health.points[0].expectedAudioStreams, 2);
        assert.equal(health.points[0].usableAudioStreams, 1);
        assert.equal(health.points[0].audioOk, false);
    });

    it('does not judge a stream that only appeared during the interval', () => {
        const samples = [
            aSample(1_000, {
                inbound: [ inboundAudio(1, 1), inboundVideo(2, 1) ]
            }),
            aSample(2_000, {
                // Stream 3 is new, so there is no earlier counter to derive a rate from. It must not be
                // counted as usable, nor held against the participant.
                inbound: [ inboundAudio(1, 2), inboundVideo(2, 2), inboundAudio(3, 0.2) ],
                outbound: [ outbound(10, 'audio', 2), outbound(11, 'video', 2) ]
            })
        ];
        const health = buildHealthTimeline({
            name: 'p01',
            role: 'sender',
            samples,
            scenario: aScenario({ senders: 2 })
        });

        assert.equal(health.points[0].usableAudioStreams, 1);
        assert.equal(health.points[0].audioOk, true);
    });
});
