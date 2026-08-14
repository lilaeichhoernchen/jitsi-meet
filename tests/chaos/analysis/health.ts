import { IInboundRtpReading, IScenarioConfig, IStatsSample, ParticipantRole } from '../types';

/**
 * Thresholds that define "usable" audio and video.
 *
 * These are the substance of the pass/fail decision, so they are stated in one place with the
 * reasoning attached rather than scattered through the analysis.
 */
export const THRESHOLDS = {
    /**
     * Minimum inbound audio packet rate. Opus at the default 20ms frame time sends 50 packets per
     * second, so 20 leaves room for well over half the packets to be lost before a stream is called
     * unusable — deliberately generous, because the question is intelligibility, not perfection.
     */
    minAudioPacketsPerSecond: 20,

    /**
     * Maximum share of audio samples the jitter buffer may manufacture. Concealment is how a receiver
     * papers over packets that never arrived; past roughly a third of the signal the result is not
     * speech any more. This is what separates "audio is arriving" from "audio is arriving and is
     * silence", which a byte counter alone cannot tell.
     */
    maxConcealmentRatio: 0.4,

    /**
     * Minimum inbound frame rate. Below about five frames per second video reads as a slideshow rather
     * than as motion.
     */
    minVideoFramesPerSecond: 5,

    /**
     * Maximum share of a sampling window that may be spent frozen. A stream can satisfy a frame rate
     * average while being frozen for half the window, which is not usable video.
     */
    maxFreezeRatio: 0.5,

    /**
     * Longest gap between two samples that a rate may still be derived from. Past this the samples
     * describe two different situations and averaging across them would invent a measurement.
     */
    maxSampleGapMs: 5_000
};

/** How the harness judged one participant at one instant. */
export interface IHealthPoint {
    /** Whether every expected remote audio stream was usable. */
    audioOk: boolean;

    /** How many remote audio streams the participant should have been receiving. */
    expectedAudioStreams: number;

    /** How many remote video streams the participant should have been receiving. */
    expectedVideoStreams: number;

    iceConnectionState?: string;

    p2pActive?: boolean;

    /** Highest inbound audio packet rate observed, for evidence. */
    peakAudioPacketsPerSecond: number;

    /** Highest inbound frame rate observed, for evidence. */
    peakVideoFramesPerSecond: number;

    /** Whether the participant was publishing audio as expected. Always true for a receiver. */
    sendAudioOk: boolean;

    /** Whether the participant was publishing video as expected. Always true for a receiver. */
    sendVideoOk: boolean;

    signallingConnected?: boolean;

    tMs: number;

    /** How many remote audio streams met the usability thresholds. */
    usableAudioStreams: number;

    /** How many remote video streams met the usability thresholds. */
    usableVideoStreams: number;

    /** Whether every expected remote video stream was usable. */
    videoOk: boolean;
}

/** A participant's health over the course of a scenario. */
export interface IParticipantHealth {
    /** Milliseconds from the run epoch to the first point where both audio and video were usable. */
    firstHealthyMs: number | null;

    participant: string;

    /** One point per usable pair of consecutive samples, in time order. */
    points: IHealthPoint[];

    role: ParticipantRole;
}

/** What the health model needs to know about a participant beyond its samples. */
export interface IHealthInputs {
    name: string;
    role: ParticipantRole;
    samples: readonly IStatsSample[];
    scenario: IScenarioConfig;
}

/**
 * Derives a health timeline from a participant's samples.
 *
 * Health is judged from rates, which means each point comes from a *pair* of samples: the collector
 * records cumulative counters so that the report stays re-analysable, and the deltas are taken here.
 *
 * The receive path is judged by counting how many remote streams are usable and comparing that with
 * how many the participant ought to be receiving. Counting rather than matching endpoints keeps the
 * decision independent of whether the signalling layer could attribute an SSRC to an owner, which is
 * best-effort.
 *
 * @param {IHealthInputs} inputs - The participant and its samples.
 * @returns {IParticipantHealth} The timeline.
 */
export function buildHealthTimeline(inputs: IHealthInputs): IParticipantHealth {
    const { name, role, samples, scenario } = inputs;
    const expected = expectedRemoteStreams(role, scenario);
    const points: IHealthPoint[] = [];
    let firstHealthyMs: number | null = null;

    for (let i = 1; i < samples.length; i++) {
        const previous = samples[i - 1];
        const current = samples[i];
        const dtMs = current.tMs - previous.tMs;

        if (dtMs <= 0 || dtMs > THRESHOLDS.maxSampleGapMs) {
            continue;
        }

        const dtSeconds = dtMs / 1_000;
        const inbound = evaluateInbound(previous.inbound, current.inbound, dtSeconds);
        const send = evaluateOutbound(previous, current, dtSeconds, role);
        const point: IHealthPoint = {
            audioOk: send.audioOk && inbound.usableAudio >= expected.audio,
            expectedAudioStreams: expected.audio,
            expectedVideoStreams: expected.video,
            iceConnectionState: current.transport?.iceConnectionState,
            p2pActive: current.p2pActive,
            peakAudioPacketsPerSecond: inbound.peakAudioPps,
            peakVideoFramesPerSecond: inbound.peakVideoFps,
            sendAudioOk: send.audioOk,
            sendVideoOk: send.videoOk,
            signallingConnected: current.signallingConnected,
            tMs: current.tMs,
            usableAudioStreams: inbound.usableAudio,
            usableVideoStreams: inbound.usableVideo,
            videoOk: send.videoOk && inbound.usableVideo >= expected.video
        };

        points.push(point);

        if (firstHealthyMs === null && point.audioOk && point.videoOk) {
            firstHealthyMs = point.tMs;
        }
    }

    return {
        firstHealthyMs,
        participant: name,
        points,
        role
    };
}

/**
 * How many remote streams of each kind a participant should be receiving.
 *
 * Only senders publish, so a sender expects to receive from every other sender and a receiver expects
 * to receive from all of them. A non-negative `channelLastN` caps how many video streams the client
 * subscribes to, and the expectation has to respect that or a large tier would fail by design.
 *
 * @param {ParticipantRole} role - The participant's role.
 * @param {IScenarioConfig} scenario - The scenario.
 * @returns {object} Expected audio and video stream counts.
 */
export function expectedRemoteStreams(
        role: ParticipantRole,
        scenario: IScenarioConfig): { audio: number; video: number; } {
    const remoteSenders = Math.max(scenario.senders - (role === 'sender' ? 1 : 0), 0);

    return {
        audio: remoteSenders,
        video: scenario.channelLastN < 0 ? remoteSenders : Math.min(remoteSenders, scenario.channelLastN)
    };
}

/**
 * Counts how many inbound streams were usable between two samples.
 *
 * @param {readonly IInboundRtpReading[]} before - Readings from the earlier sample.
 * @param {readonly IInboundRtpReading[]} after - Readings from the later sample.
 * @param {number} dtSeconds - The interval between them.
 * @returns {object} Usable counts and the best rates seen.
 */
function evaluateInbound(
        before: readonly IInboundRtpReading[],
        after: readonly IInboundRtpReading[],
        dtSeconds: number): {
            peakAudioPps: number;
            peakVideoFps: number;
            usableAudio: number;
            usableVideo: number;
        } {
    const earlier = new Map(before.map(reading => [ reading.ssrc, reading ]));
    let usableAudio = 0;
    let usableVideo = 0;
    let peakAudioPps = 0;
    let peakVideoFps = 0;

    for (const reading of after) {
        const previous = earlier.get(reading.ssrc);

        if (!previous) {
            // A stream that appeared during this interval has no rate yet. It is neither counted as
            // usable nor held against the participant; the next interval will judge it.
            continue;
        }

        if (reading.kind === 'audio') {
            const pps = Math.max(reading.packetsReceived - previous.packetsReceived, 0) / dtSeconds;
            const samplesDelta = Math.max(
                (reading.totalSamplesReceived ?? 0) - (previous.totalSamplesReceived ?? 0), 0);
            const concealedDelta = Math.max((reading.concealedSamples ?? 0) - (previous.concealedSamples ?? 0), 0);

            // With no sample counters to compare, concealment cannot be assessed and the packet rate
            // has to stand on its own rather than the stream being failed for missing data.
            const concealmentRatio = samplesDelta > 0 ? concealedDelta / samplesDelta : 0;

            peakAudioPps = Math.max(peakAudioPps, pps);

            if (pps >= THRESHOLDS.minAudioPacketsPerSecond && concealmentRatio < THRESHOLDS.maxConcealmentRatio) {
                usableAudio++;
            }
        } else {
            const fps = Math.max((reading.framesDecoded ?? 0) - (previous.framesDecoded ?? 0), 0) / dtSeconds;
            const frozenSeconds = Math.max(
                (reading.freezeDurationSec ?? 0) - (previous.freezeDurationSec ?? 0), 0);

            peakVideoFps = Math.max(peakVideoFps, fps);

            if (fps >= THRESHOLDS.minVideoFramesPerSecond
                    && frozenSeconds < dtSeconds * THRESHOLDS.maxFreezeRatio) {
                usableVideo++;
            }
        }
    }

    return {
        peakAudioPps,
        peakVideoFps,
        usableAudio,
        usableVideo
    };
}

/**
 * Decides whether a participant was publishing as expected between two samples.
 *
 * A receiver publishes nothing by design, so its send path is always considered fine and its health
 * rests entirely on what it receives.
 *
 * @param {IStatsSample} before - The earlier sample.
 * @param {IStatsSample} after - The later sample.
 * @param {number} dtSeconds - The interval between them.
 * @param {ParticipantRole} role - The participant's role.
 * @returns {object} Whether audio and video were being sent.
 */
function evaluateOutbound( // eslint-disable-line max-params
        before: IStatsSample,
        after: IStatsSample,
        dtSeconds: number,
        role: ParticipantRole): { audioOk: boolean; videoOk: boolean; } {
    if (role === 'receiver') {
        return {
            audioOk: true,
            videoOk: true
        };
    }

    const earlier = new Map(before.outbound.map(reading => [ reading.ssrc, reading ]));
    let audioOk = false;
    let videoOk = false;

    for (const reading of after.outbound) {
        const previous = earlier.get(reading.ssrc);

        if (!previous) {
            continue;
        }

        if (reading.kind === 'audio') {
            audioOk = audioOk || reading.bytesSent > previous.bytesSent;
        } else {
            const fps = Math.max((reading.framesEncoded ?? 0) - (previous.framesEncoded ?? 0), 0) / dtSeconds;

            videoOk = videoOk || (fps >= THRESHOLDS.minVideoFramesPerSecond && reading.bytesSent > previous.bytesSent);
        }
    }

    return {
        audioOk,
        videoOk
    };
}
