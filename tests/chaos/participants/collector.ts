import type { IStatsSample } from '../types';

import type { IJitsiApp, IJitsiRoom } from './appSurface';

/**
 * The jitsi-meet application object on `window`. See ./appSurface.ts for what the harness reads
 * from it and why. The type import above is erased at compile time, so the functions in this file
 * stay self-contained when they are serialised into the browser.
 */
declare const APP: IJitsiApp | undefined;

/**
 * Name of the global the in-page collector keeps its state under.
 *
 * Passed into the injected functions rather than referenced by them, because a function shipped to
 * the browser cannot close over module scope.
 */
export const COLLECTOR_GLOBAL = '__jitsiChaosCollector';

/** Settings handed to the collector when it is installed. */
export interface ICollectorOptions {
    /**
     * The harness epoch as a `Date.now()` value. Sample timestamps are recorded relative to it so
     * that samples from every browser share one timeline.
     */
    epochMs: number;

    /** The name of the window property to store collector state under. */
    globalName: string;

    /** How often to record a sample. */
    intervalMs: number;

    /** Maximum number of samples to buffer; the oldest are dropped past this. */
    maxSamples: number;
}

/** What a drain returns. */
export interface IDrainResult {
    /** Number of samples discarded because the buffer was full. */
    dropped: number;

    /** Number of sampling attempts that failed. */
    errors: number;

    /** True when no collector was installed, for example after an unexpected page reload. */
    missing: boolean;

    samples: IStatsSample[];
}

/** State the collector keeps on `window`. */
interface ICollectorState {
    dropped: number;
    errors: number;
    intervalId: number;
    samples: IStatsSample[];
}

/**
 * Installs the sampling collector in the page.
 *
 * Sampling happens in the page rather than by polling from the host for two reasons: it keeps a
 * steady cadence that host round trips could not guarantee, and it keeps recording while the host
 * cannot reach the browser at all — exactly the situation the network interface fault creates. Those
 * samples are delivered by the next successful drain, so outage windows stay accurate across a
 * control channel blackout.
 *
 * Installing twice is safe; any previous collector is stopped first.
 *
 * This function is serialised and executed in the browser, so its body may not reference anything
 * from module scope. Everything it needs is either a browser global or arrives through `options`.
 *
 * @param {ICollectorOptions} options - Sampling settings.
 * @returns {void}
 */
export function installCollector(options: ICollectorOptions): void {
    /**
     * Narrows a value from a stats dictionary to a finite number.
     *
     * The DOM types only declare `id`, `type` and `timestamp` on `RTCStats`, so every other field
     * has to be read defensively.
     *
     * @param {unknown} value - The candidate.
     * @returns {number | undefined} The number, or undefined.
     */
    const num = (value: unknown): number | undefined =>
        typeof value === 'number' && Number.isFinite(value) ? value : undefined;

    /**
     * Narrows a value from a stats dictionary to a string.
     *
     * @param {unknown} value - The candidate.
     * @returns {string | undefined} The string, or undefined.
     */
    const text = (value: unknown): string | undefined => typeof value === 'string' ? value : undefined;

    /**
     * Resolves the endpoint that owns an SSRC, when the signalling layer can say.
     *
     * Best effort: the analysis primarily counts how many inbound streams are usable, so a missing
     * attribution costs detail rather than correctness.
     *
     * @param {IJitsiRoom | undefined} room - The conference room.
     * @param {number | undefined} ssrc - The SSRC to look up.
     * @returns {string | undefined} The endpoint id.
     */
    const ssrcOwner = (room: IJitsiRoom | undefined, ssrc: number | undefined): string | undefined => {
        if (ssrc === undefined) {
            return undefined;
        }

        try {
            return room?._signalingLayer?.getSSRCOwner?.(ssrc) ?? undefined;
        } catch {
            return undefined;
        }
    };

    /**
     * Extracts facts about the selected candidate pair.
     *
     * The stats report accumulates every candidate pair ever tried, so the active one is taken from
     * the transport's `selectedCandidatePairId`, falling back to the busiest nominated pair.
     *
     * @param {RTCPeerConnection} pc - The peer connection the report came from.
     * @param {Map} reports - The stats report indexed by id.
     * @returns {object} The transport reading.
     */
    const readTransport = (pc: RTCPeerConnection, reports: Map<string, Record<string, unknown>>) => {
        let transport: Record<string, unknown> | undefined;
        const nominated: Record<string, unknown>[] = [];

        reports.forEach(entry => {
            if (entry.type === 'transport') {
                transport = entry;
            } else if (entry.type === 'candidate-pair' && entry.nominated === true && entry.state === 'succeeded') {
                nominated.push(entry);
            }
        });

        const selectedId = text(transport?.selectedCandidatePairId);
        const pair = (selectedId === undefined ? undefined : reports.get(selectedId))
            ?? nominated.sort((a, b) => (num(b.bytesSent) ?? 0) - (num(a.bytesSent) ?? 0))[0];
        const local = reports.get(text(pair?.localCandidateId) ?? '');
        const remote = reports.get(text(pair?.remoteCandidateId) ?? '');
        const rtt = num(pair?.currentRoundTripTime);

        // No single field marks a relayed candidate across browsers: Chrome sometimes reports a
        // relayed local candidate as 'prflx', and Firefox does not populate `url`. Any of the three
        // signals is conclusive, matching tests/specs/misc/connectivity.spec.ts.
        const usingTurn = Boolean(local
            && (local.candidateType === 'relay'
                || /^turns?:/.test(text(local.url) ?? '')
                || (text(local.relayProtocol) ?? '').length > 0));

        return {
            availableOutgoingBitrate: num(pair?.availableOutgoingBitrate)
                ?? num(transport?.availableOutgoingBitrate),
            iceConnectionState: pc.iceConnectionState,
            localCandidateType: text(local?.candidateType),
            protocol: text(remote?.protocol),
            remoteCandidateType: text(remote?.candidateType),
            remotePort: num(remote?.port),
            rttMs: rtt === undefined ? undefined : Math.round(rtt * 1000),
            usingTurn
        };
    };

    const holder = window as unknown as Record<string, ICollectorState | undefined>;
    const previous = holder[options.globalName];

    if (previous && previous.intervalId !== 0) {
        clearInterval(previous.intervalId);
    }

    const state: ICollectorState = {
        dropped: 0,
        errors: 0,
        intervalId: 0,
        samples: []
    };

    holder[options.globalName] = state;

    /**
     * Appends a sample, dropping the oldest once the buffer is full.
     *
     * @param {IStatsSample} entry - The sample.
     * @returns {void}
     */
    const push = (entry: IStatsSample): void => {
        while (state.samples.length >= options.maxSamples) {
            state.samples.shift();
            state.dropped++;
        }

        state.samples.push(entry);
    };

    /**
     * Records one sample.
     *
     * Never throws: a failure is counted so that it cannot stop the interval and silently blind the
     * run.
     *
     * @returns {void}
     */
    const sample = (): void => {
        try {
            const room = typeof APP === 'undefined' ? undefined : APP?.conference?._room;
            const p2pActive = room?.isP2PActive?.() === true;
            const session = p2pActive ? room?.p2pJingleSession : room?.jvbJingleSession;
            const pc = session?.peerconnection?.peerconnection;
            const connection = room?.xmpp?.connection;
            const common = {
                conferenceParticipantCount: room?.getParticipantCount?.(),
                p2pActive,
                signallingConnected: connection === undefined ? undefined : connection.connected === true,
                tMs: Date.now() - options.epochMs
            };

            if (!pc) {
                // Worth recording: "no peer connection at all" is a distinct, diagnostic state.
                push({
                    ...common,
                    inbound: [],
                    outbound: []
                });

                return;
            }

            pc.getStats().then(report => {
                const reports = new Map<string, Record<string, unknown>>();

                report.forEach((entry: unknown, id: string) => {
                    if (typeof entry === 'object' && entry !== null) {
                        reports.set(id, entry as Record<string, unknown>);
                    }
                });

                const inbound: IStatsSample['inbound'] = [];
                const outbound: IStatsSample['outbound'] = [];

                reports.forEach(entry => {
                    const jitter = num(entry.jitter);

                    if (entry.type === 'inbound-rtp') {
                        inbound.push({
                            bytesReceived: num(entry.bytesReceived) ?? 0,
                            concealedSamples: num(entry.concealedSamples),
                            framesDecoded: num(entry.framesDecoded),
                            freezeDurationSec: num(entry.totalFreezesDuration),
                            jitterMs: jitter === undefined ? undefined : Math.round(jitter * 1000),
                            kind: entry.kind === 'video' ? 'video' : 'audio',
                            packetsLost: num(entry.packetsLost) ?? 0,
                            packetsReceived: num(entry.packetsReceived) ?? 0,
                            remoteEndpointId: ssrcOwner(room, num(entry.ssrc)),
                            ssrc: num(entry.ssrc) ?? 0,
                            totalSamplesReceived: num(entry.totalSamplesReceived)
                        });
                    } else if (entry.type === 'outbound-rtp') {
                        outbound.push({
                            bytesSent: num(entry.bytesSent) ?? 0,
                            framesEncoded: num(entry.framesEncoded),
                            kind: entry.kind === 'video' ? 'video' : 'audio',
                            qualityLimitationReason: text(entry.qualityLimitationReason),
                            ssrc: num(entry.ssrc) ?? 0
                        });
                    }
                });

                push({
                    ...common,
                    inbound,
                    outbound,
                    transport: readTransport(pc, reports)
                });
            })
            .catch(() => {
                state.errors++;
            });
        } catch {
            state.errors++;
        }
    };

    state.intervalId = setInterval(sample, options.intervalMs) as unknown as number;

    // Take one immediately so the first sample is not delayed by a whole interval.
    sample();
}

/**
 * Removes and returns everything the collector has buffered.
 *
 * Serialised and executed in the browser, so the body may not reference module scope.
 *
 * @param {string} globalName - The window property the collector stores its state under.
 * @returns {IDrainResult} The buffered samples and the collector's counters.
 */
export function drainCollector(globalName: string): IDrainResult {
    const holder = window as unknown as Record<string, ICollectorState | undefined>;
    const state = holder[globalName];

    if (!state) {
        return {
            dropped: 0,
            errors: 0,
            missing: true,
            samples: []
        };
    }

    const result = {
        dropped: state.dropped,
        errors: state.errors,
        missing: false,
        samples: state.samples
    };

    state.dropped = 0;
    state.errors = 0;
    state.samples = [];

    return result;
}

/**
 * Stops the collector.
 *
 * Serialised and executed in the browser, so the body may not reference module scope.
 *
 * @param {string} globalName - The window property the collector stores its state under.
 * @returns {void}
 */
export function stopCollector(globalName: string): void {
    const holder = window as unknown as Record<string, ICollectorState | undefined>;
    const state = holder[globalName];

    if (state && state.intervalId !== 0) {
        clearInterval(state.intervalId);
        state.intervalId = 0;
    }
}
