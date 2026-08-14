import { ALL_FAULT_TYPES } from './faults/registry';
import {
    IFaultExecution,
    IInboundRtpReading,
    IOutboundRtpReading,
    IParticipantReport,
    IScenarioConfig,
    IScenarioPhases,
    IScenarioReport,
    IServerEvidence,
    IStatsSample
} from './types';

/**
 * Builders for the shapes the analysis operates on.
 *
 * Used only by the `*.test.ts` files. Each builder produces a valid, healthy default that a test then
 * perturbs in exactly the one way it cares about, so a test reads as "healthy, except for this".
 */

/** Packets per second Opus sends at the default 20ms frame time. */
const OPUS_PACKETS_PER_SECOND = 50;

/** Samples per second in a 48kHz audio stream. */
const AUDIO_SAMPLE_RATE = 48_000;

/** A comfortable video frame rate. */
const VIDEO_FPS = 30;

/**
 * A scenario configuration.
 *
 * @param {Partial<IScenarioConfig>} overrides - Fields to change.
 * @returns {IScenarioConfig} The scenario.
 */
export function aScenario(overrides: Partial<IScenarioConfig> = {}): IScenarioConfig {
    return {
        baselineMs: 20_000,
        chaosMs: 120_000,
        channelLastN: -1,
        description: 'test scenario',
        faultTypes: ALL_FAULT_TYPES,
        id: 'test',
        p2pEnabled: false,
        participants: 3,
        recoveryMs: 30_000,
        senders: 3,
        ...overrides
    };
}

/**
 * An inbound audio reading whose counters correspond to `seconds` of clean audio.
 *
 * @param {number} ssrc - The stream identifier.
 * @param {number} seconds - How much audio has been received in total.
 * @param {object} overrides - Fields to change.
 * @returns {IInboundRtpReading} The reading.
 */
export function inboundAudio(
        ssrc: number,
        seconds: number,
        overrides: Partial<IInboundRtpReading> = {}): IInboundRtpReading {
    return {
        bytesReceived: Math.round(seconds * 8_000),
        concealedSamples: 0,
        kind: 'audio',
        packetsLost: 0,
        packetsReceived: Math.round(seconds * OPUS_PACKETS_PER_SECOND),
        ssrc,
        totalSamplesReceived: Math.round(seconds * AUDIO_SAMPLE_RATE),
        ...overrides
    };
}

/**
 * An inbound video reading whose counters correspond to `seconds` of clean video.
 *
 * @param {number} ssrc - The stream identifier.
 * @param {number} seconds - How much video has been received in total.
 * @param {object} overrides - Fields to change.
 * @returns {IInboundRtpReading} The reading.
 */
export function inboundVideo(
        ssrc: number,
        seconds: number,
        overrides: Partial<IInboundRtpReading> = {}): IInboundRtpReading {
    return {
        bytesReceived: Math.round(seconds * 60_000),
        framesDecoded: Math.round(seconds * VIDEO_FPS),
        freezeDurationSec: 0,
        kind: 'video',
        packetsLost: 0,
        packetsReceived: Math.round(seconds * 300),
        ssrc,
        ...overrides
    };
}

/**
 * An outbound reading whose counters correspond to `seconds` of publishing.
 *
 * @param {number} ssrc - The stream identifier.
 * @param {'audio' | 'video'} kind - Which media.
 * @param {number} seconds - How much has been sent in total.
 * @returns {IOutboundRtpReading} The reading.
 */
export function outbound(ssrc: number, kind: 'audio' | 'video', seconds: number): IOutboundRtpReading {
    return kind === 'audio'
        ? {
            bytesSent: Math.round(seconds * 8_000),
            kind,
            ssrc
        }
        : {
            bytesSent: Math.round(seconds * 60_000),
            framesEncoded: Math.round(seconds * VIDEO_FPS),
            kind,
            ssrc
        };
}

/**
 * A healthy sample for a sender receiving one remote sender.
 *
 * @param {number} tMs - When the sample was taken.
 * @param {Partial<IStatsSample>} overrides - Fields to change.
 * @returns {IStatsSample} The sample.
 */
export function aSample(tMs: number, overrides: Partial<IStatsSample> = {}): IStatsSample {
    const seconds = tMs / 1_000;

    return {
        conferenceParticipantCount: 2,
        inbound: [ inboundAudio(1, seconds), inboundVideo(2, seconds) ],
        outbound: [ outbound(10, 'audio', seconds), outbound(11, 'video', seconds) ],
        p2pActive: false,
        signallingConnected: true,
        tMs,
        transport: {
            iceConnectionState: 'connected',
            localCandidateType: 'host',
            protocol: 'udp',
            remoteCandidateType: 'host',
            remotePort: 10_000,
            rttMs: 5,
            usingTurn: false
        },
        ...overrides
    };
}

/**
 * A run of healthy samples at one second intervals.
 *
 * @param {number} count - How many samples.
 * @param {number} startMs - When the first sample was taken.
 * @returns {IStatsSample[]} The samples.
 */
export function healthySamples(count: number, startMs = 1_000): IStatsSample[] {
    return Array.from({ length: count }, (_, index) => aSample(startMs + (index * 1_000)));
}

/**
 * A fault that was injected and healed.
 *
 * @param {Partial<IFaultExecution>} overrides - Fields to change.
 * @returns {IFaultExecution} The fault.
 */
export function aFault(overrides: Partial<IFaultExecution> = {}): IFaultExecution {
    return {
        affectedParticipants: [ 'p01' ],
        atMs: 0,
        durationMs: 10_000,
        healedAtMs: 20_000,
        id: 'f01',
        impact: {
            allowsAudioOutage: true,
            allowsVideoOutage: true,
            recoveryBudgetMs: 20_000
        },
        injectedAtMs: 10_000,
        params: {},
        scope: 'client-group',
        status: 'healed',
        target: '1',
        type: 'nic_down',
        ...overrides
    };
}

/**
 * A participant that joined and had media.
 *
 * @param {string} name - The participant name.
 * @param {Partial<IParticipantReport>} overrides - Fields to change.
 * @returns {IParticipantReport} The participant.
 */
export function aParticipant(name: string, overrides: Partial<IParticipantReport> = {}): IParticipantReport {
    return {
        clientGroup: 1,
        joinedAtMs: 1_000,
        mediaEstablishedAtMs: 3_000,
        name,
        probeGaps: [],
        role: 'sender',
        ...overrides
    };
}

/**
 * Phase boundaries for a scenario that ran to completion.
 *
 * @param {Partial<IScenarioPhases>} overrides - Fields to change.
 * @returns {IScenarioPhases} The phases.
 */
export function aPhases(overrides: Partial<IScenarioPhases> = {}): IScenarioPhases {
    return {
        baselineEndMs: 20_000,
        baselineStartMs: 0,
        chaosEndMs: 140_000,
        chaosStartMs: 20_000,
        recoveryEndMs: 170_000,
        recoveryStartMs: 140_000,
        ...overrides
    };
}

/**
 * Empty server-side evidence.
 *
 * @param {Partial<IServerEvidence>} overrides - Fields to change.
 * @returns {IServerEvidence} The evidence.
 */
export function aServerEvidence(overrides: Partial<IServerEvidence> = {}): IServerEvidence {
    return {
        bridgeHealthGaps: [],
        bridgeLogMatches: [],
        bridgeRestartCount: 0,
        bridgeStats: [],
        ...overrides
    };
}

/**
 * A scenario report, for the run-level rules.
 *
 * @param {Partial<IScenarioReport>} overrides - Fields to change.
 * @returns {IScenarioReport} The report.
 */
export function aScenarioReport(overrides: Partial<IScenarioReport> = {}): IScenarioReport {
    return {
        clientGroups: [ 1 ],
        config: aScenario(),
        diagnoses: [],
        faults: [],
        outages: [],
        outcome: 'pass',
        participants: [ aParticipant('p01'), aParticipant('p02') ],
        phases: aPhases(),
        roomName: 'test-room',
        serverEvidence: aServerEvidence(),
        skippedFaultKinds: [],
        sloResults: [],
        ...overrides
    };
}
