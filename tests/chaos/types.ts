/**
 * Shared types for the chaos test harness.
 *
 * The types in this file double as the contract for the machine-readable report written to
 * `test-results/chaos/report.json`. `report/schema.json` is the JSON Schema counterpart and must
 * be kept in sync with `IChaosReport`.
 */

/** The kind of media a measurement or outage refers to. */
export type MediaKind = 'audio' | 'video';

/**
 * What a participant is expected to do with media.
 *
 * `sender` publishes audio and video and is graded on both the send and the receive path.
 * `receiver` joins muted (but subscribed) and is graded on the receive path only. Large tiers use
 * mostly receivers so that encoder CPU on the test host does not become the thing under test.
 */
export type ParticipantRole = 'receiver' | 'sender';

/** The component a diagnosis blames for an outage. */
export type Component
    = 'client-cpu'
    | 'client-network'
    | 'jicofo'
    | 'jvb'
    | 'prosody'
    | 'turn'
    | 'unknown'
    | 'web';

/** How much trust to place in a diagnosis. */
export type Confidence = 'high' | 'low' | 'medium';

/** The outcome of a scenario, an SLO or the run as a whole. */
export type Outcome = 'error' | 'fail' | 'pass' | 'skipped';

/** How an SLO violation is treated. `error` fails the run, `warn` is reported only. */
export type Severity = 'error' | 'warn';

/** Every fault type the harness can inject. */
export type FaultType
    = 'bandwidth_limit'
    | 'cpu_throttle'
    | 'jvb_restart'
    | 'nic_down'
    | 'packet_latency'
    | 'packet_loss'
    | 'udp_block'
    | 'websocket_interrupt';

/**
 * What a fault is applied to.
 *
 * `client-group` targets one client container's network namespace, which is shared by every
 * participant hosted in that container. `participant` targets a single browser session through
 * the DevTools protocol. `bridge` targets the JVB container.
 */
export type FaultScope = 'bridge' | 'client-group' | 'participant';

/**
 * A single stats reading for one inbound RTP stream.
 *
 * Values are cumulative as reported by `getStats()`; rates are derived on the host from
 * consecutive samples. Keeping the raw counters means a report can be re-analysed after the fact
 * without re-running the conference.
 */
export interface IInboundRtpReading {
    /** Cumulative `bytesReceived`. */
    bytesReceived: number;
    /** Cumulative `concealedSamples`, audio only. Used to detect audio that arrives but is silence. */
    concealedSamples?: number;
    /** Cumulative `framesDecoded`, video only. */
    framesDecoded?: number;
    /** Cumulative `totalFreezesDuration` in seconds, video only. */
    freezeDurationSec?: number;
    /** Jitter in milliseconds. */
    jitterMs?: number;
    kind: MediaKind;
    /** Cumulative `packetsLost`. Can decrease in theory; the analysis clamps negative deltas. */
    packetsLost: number;
    /** Cumulative `packetsReceived`. */
    packetsReceived: number;
    /** The remote endpoint id this stream belongs to, when the signalling layer could resolve it. */
    remoteEndpointId?: string;
    ssrc: number;
    /** Cumulative `totalSamplesReceived`, audio only. */
    totalSamplesReceived?: number;
}

/** A single stats reading for one outbound RTP stream. */
export interface IOutboundRtpReading {
    /** Cumulative `bytesSent`. */
    bytesSent: number;
    /** Cumulative `framesEncoded`, video only. */
    framesEncoded?: number;
    kind: MediaKind;
    /** The most recent `qualityLimitationReason` ('cpu', 'bandwidth', 'none', ...). */
    qualityLimitationReason?: string;
    ssrc: number;
}

/** Transport-level facts about one peer connection, used as diagnostic evidence. */
export interface ITransportReading {
    /** Estimated available outgoing bitrate in bits per second, when the browser reports it. */
    availableOutgoingBitrate?: number;
    /** ICE connection state of the peer connection. */
    iceConnectionState?: string;
    /** Candidate type of the selected local candidate ('host', 'srflx', 'prflx', 'relay'). */
    localCandidateType?: string;
    /** Transport protocol of the selected pair ('udp' or 'tcp'). */
    protocol?: string;
    /** Candidate type of the selected remote candidate. */
    remoteCandidateType?: string;
    /** Remote port of the selected pair. 10000 for a default JVB deployment. */
    remotePort?: number;
    /** Round trip time of the selected candidate pair, in milliseconds. */
    rttMs?: number;
    /** True when the selected pair is relayed through a TURN server. */
    usingTurn?: boolean;
}

/**
 * One sample produced by the in-page collector.
 *
 * Samples are buffered in the page and drained by the host, so a sample can be recorded while the
 * host is unable to reach the browser (for example during a NIC-down fault) and delivered later.
 */
export interface IStatsSample {
    /** Number of remote participants the client currently knows about. */
    conferenceParticipantCount?: number;
    /** Inbound streams on the active peer connection. */
    inbound: IInboundRtpReading[];
    /** Outbound streams on the active peer connection. */
    outbound: IOutboundRtpReading[];
    /** True when lib-jitsi-meet reports the P2P connection as the active one. */
    p2pActive?: boolean;
    /** True when the XMPP (WebSocket or BOSH) signalling connection is up. */
    signallingConnected?: boolean;
    /** Milliseconds since the harness epoch for the run. */
    tMs: number;
    transport?: ITransportReading;
}

/** A window during which the harness could not reach a browser, and why. */
export interface IProbeGap {
    endMs: number;
    /** True when a fault was active that is expected to break the control channel. */
    expected: boolean;
    reason: string;
    startMs: number;
}

/** A participant's configuration and per-run results. */
export interface IParticipantReport {
    /** The client container that hosts this participant's browser session. */
    clientGroup: number;
    /** Reason the participant failed to join or crashed, when applicable. */
    failure?: string;
    /** Milliseconds since the harness epoch at which the MUC was joined, or null when it never was. */
    joinedAtMs: number | null;
    /**
     * Milliseconds since the harness epoch of the first sample with usable audio and video, or null
     * when that never happened. Establishment time is this minus `joinedAtMs`.
     */
    mediaEstablishedAtMs: number | null;
    /** Stable id, for example `p03`. */
    name: string;
    /** Windows where stats could not be collected. */
    probeGaps: IProbeGap[];
    role: ParticipantRole;
}

/** Parameters of a scheduled fault. Shape depends on `type`; documented per fault in faults/. */
export type FaultParams = Record<string, boolean | number | string>;

/**
 * How much damage a fault is allowed to do before it counts as an SLO violation.
 *
 * This is what makes pass/fail objective: a fault that blackholes the bridge is *expected* to
 * interrupt media, while 15% packet loss is not, and both are graded against their own budget.
 */
export interface IImpactBudget {
    /** Whether a full audio interruption is acceptable while the fault is active. */
    allowsAudioOutage: boolean;
    /** Whether a full video interruption is acceptable while the fault is active. */
    allowsVideoOutage: boolean;
    /** Milliseconds after healing within which every participant must be healthy again. */
    recoveryBudgetMs: number;
}

/** A fault as scheduled by the seeded scheduler, before it is executed. */
export interface IScheduledFault {
    /** Milliseconds after the start of the chaos phase at which to inject. */
    atMs: number;
    /** How long to keep the fault active. */
    durationMs: number;
    id: string;
    impact: IImpactBudget;
    params: FaultParams;
    scope: FaultScope;
    /** Client group index, participant name or `bridge`, depending on `scope`. */
    target: string;
    type: FaultType;
}

/** A fault as actually executed, with timestamps and outcome. */
export interface IFaultExecution extends IScheduledFault {
    /** Participants whose media path this fault could affect. */
    affectedParticipants: string[];
    /** When the fault was healed, in milliseconds since the harness epoch. */
    healedAtMs: number | null;
    /** When the fault was injected, in milliseconds since the harness epoch. */
    injectedAtMs: number | null;
    /** Populated when the fault could not be applied, for example against an external SUT. */
    skipReason?: string;
    status: 'healed' | 'injected' | 'skipped' | 'failed';
}

/** A contiguous period during which a participant did not have usable media. */
export interface IOutage {
    /** Ids of faults active at any point during the outage window. */
    activeFaultIds: string[];
    durationMs: number;
    /** Null when the outage was still ongoing when the scenario ended. */
    endMs: number | null;
    id: string;
    mediaKind: MediaKind;
    /** Whether the outage extended past the recovery budget of the faults that caused it. */
    overBudget: boolean;
    participant: string;
    /** Milliseconds from the last fault healing to the end of the outage, when applicable. */
    recoveryMs: number | null;
    startMs: number;
}

/** A window during which a server component did not report itself healthy. */
export interface IHealthGap {
    /** Null when the component was still unhealthy at the end of the scenario. */
    endMs: number | null;
    startMs: number;
}

/** One reading of the bridge's Colibri statistics. */
export interface IBridgeStatsSample {
    atMs: number;
    conferences?: number;
    endpointsSendingAudio?: number;
    endpointsSendingVideo?: number;
    participants?: number;
}

/**
 * What the deployment itself reported while a scenario ran.
 *
 * Collected so a diagnosis can be corroborated from the other side. A client reporting no inbound
 * media means something quite different depending on whether the bridge saw it join at all.
 */
export interface IServerEvidence {
    /** Windows in which the bridge's health endpoint did not answer with success. */
    bridgeHealthGaps: IHealthGap[];

    /** Notable lines matched in the bridge's log. */
    bridgeLogMatches: string[];

    /** How many times the harness restarted the bridge. */
    bridgeRestartCount: number;

    /** Colibri statistics over time. */
    bridgeStats: IBridgeStatsSample[];
}

/** A single observed fact supporting a diagnosis. */
export interface IEvidence {
    /** Milliseconds since the harness epoch, when the fact is tied to a point in time. */
    atMs?: number;
    /** Free-form note explaining why this fact matters. */
    detail?: string;
    /** Dotted signal name, for example `transport.iceConnectionState`. */
    signal: string;
    value: boolean | number | string | null;
}

/** The harness's conclusion about what caused one or more outages. */
export interface IDiagnosis {
    /** Which component to look at. */
    component: Component;
    confidence: Confidence;
    evidence: IEvidence[];
    /** Human-readable explanation, safe to paste into an incident channel. */
    explanation: string;
    /** Outage ids this diagnosis covers. Empty for run-level diagnoses. */
    outageIds: string[];
    /** What an operator should do next. */
    remediation: string;
    /** Id of the rule that fired, for example `BRIDGE_UDP_BLOCKED`. */
    ruleId: string;
    /** Scenario ids this diagnosis draws on. */
    scenarioIds: string[];
}

/** The result of evaluating one SLO. */
export interface ISloResult {
    /** What was measured, for example `0.973`. Null when there was nothing to measure. */
    actual: number | null;
    /** Comparison direction, for rendering and for schema consumers. */
    comparison: 'max' | 'min';
    description: string;
    /** Extra context, for example which participant was worst. */
    detail?: string;
    id: string;
    outcome: Outcome;
    severity: Severity;
    threshold: number;
    /** Unit of `actual` and `threshold`, for example `ratio` or `ms`. */
    unit: string;
}

/** Aggregate SLO counts for the whole run. */
export interface ISloSummary {
    errors: number;
    passed: number;
    skipped: number;
    warnings: number;
}

/** How a scenario configures its conference. */
export interface IScenarioConfig {
    /** How long to run the fault-free baseline phase before injecting anything. */
    baselineMs: number;
    /** Value for the `channelLastN` config override. -1 subscribes to every sender. */
    channelLastN: number;
    /** How long to run the chaos phase. */
    chaosMs: number;
    /** Human-readable summary shown in logs and reports. */
    description: string;
    /** Fault types this scenario is allowed to schedule. */
    faultTypes: FaultType[];
    /** Stable id, for example `tier-03`. */
    id: string;
    /**
     * Whether P2P is left enabled. Tier 2 runs with P2P enabled because that is what a real
     * two-person call does, which is exactly what makes the "2 works but 3+ fails" signal
     * meaningful. Bridge faults are skipped for such scenarios.
     */
    p2pEnabled: boolean;
    /** Total number of participants. */
    participants: number;
    /** How long to wait after the last fault heals before grading recovery. */
    recoveryMs: number;
    /** How many participants publish audio and video. The rest join muted and only receive. */
    senders: number;
}

/** Everything the harness learned about one scenario. */
export interface IScenarioReport {
    /** Client container ids used, for log collection. */
    clientGroups: number[];
    config: IScenarioConfig;
    diagnoses: IDiagnosis[];
    /** Populated when the scenario aborted rather than completing with failures. */
    error?: string;
    faults: IFaultExecution[];
    outages: IOutage[];
    outcome: Outcome;
    participants: IParticipantReport[];
    /** Phase boundaries in milliseconds since the harness epoch. */
    phases: IScenarioPhases;
    /** The room the scenario used, for cross-referencing server logs. */
    roomName: string;
    /** What the deployment reported about itself while the scenario ran. */
    serverEvidence: IServerEvidence;
    skipReason?: string;
    /** Fault kinds that were applicable but did not fit in the chaos window, so were not exercised. */
    skippedFaultKinds: string[];
    sloResults: ISloResult[];
}

/** Phase boundaries of a scenario, in milliseconds since the harness epoch. */
export interface IScenarioPhases {
    baselineEndMs: number;
    baselineStartMs: number;
    chaosEndMs: number;
    chaosStartMs: number;
    recoveryEndMs: number;
    recoveryStartMs: number;
}

/** Facts about the machine and deployment the run executed against. */
export interface IEnvironmentInfo {
    /** Base URL the participants joined. */
    baseUrl: string;
    /** Browser version reported by the first session that started. */
    browserVersion?: string;
    /** Logical CPU count of the host running the harness. */
    cpuCount: number;
    /** Docker server version, when Docker is in use. */
    dockerVersion?: string;
    /** Image references of the SUT services, when the bundled SUT is used. */
    images?: Record<string, string>;
    nodeVersion: string;
    platform: string;
    /** Whether the SUT was managed by the harness or supplied externally. */
    sutMode: 'external' | 'managed';
    /** Total host memory in megabytes. */
    totalMemoryMb: number;
}

/** The top-level machine-readable artifact. Mirrors `report/schema.json`. */
export interface IChaosReport {
    createdAt: string;
    /** Wall-clock duration of the whole run. */
    durationMs: number;
    environment: IEnvironmentInfo;
    outcome: Outcome;
    runId: string;
    /** Diagnoses derived from comparing scenarios against each other. */
    runLevelDiagnoses: IDiagnosis[];
    scenarios: IScenarioReport[];
    /** Bumped when the report shape changes incompatibly. */
    schemaVersion: number;
    /** The seed that produced this run's fault schedule. Replay with `--replay`. */
    seed: number;
    sloSummary: ISloSummary;
}
