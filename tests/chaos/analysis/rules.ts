import {
    Component,
    Confidence,
    IDiagnosis,
    IEvidence,
    IFaultExecution,
    IOutage,
    IParticipantReport,
    IScenarioConfig,
    IScenarioReport,
    IServerEvidence
} from '../types';

import { IHealthPoint, IParticipantHealth } from './health';

/** ICE states in which no media can be flowing. */
const DEAD_ICE_STATES = [ 'checking', 'closed', 'disconnected', 'failed', 'new' ];

/**
 * How many samples at the end of an interruption must show no session before it is treated as a lost
 * conference rather than a broken media path.
 */
const SESSION_LOSS_TAIL_POINTS = 3;

/** The `tc netem` fault types, which degrade a link rather than severing it. */
const DEGRADING_FAULT_TYPES = [ 'bandwidth_limit', 'packet_latency', 'packet_loss' ];

/** Everything a rule may look at when explaining one outage. */
export interface IOutageContext {
    /** Faults as they were actually executed, including the ones that were skipped. */
    faults: readonly IFaultExecution[];

    /** The affected participant's health timeline. */
    health: IParticipantHealth;

    /** Every participant's health timeline, keyed by name. */
    healthByParticipant: ReadonlyMap<string, IParticipantHealth>;

    /** The outage being explained. */
    outage: IOutage;

    /** Every outage in the scenario, so a rule can tell "only me" from "everybody". */
    outages: readonly IOutage[];

    participants: readonly IParticipantReport[];

    scenario: IScenarioConfig;

    scenarioId: string;

    /** What the deployment reported about itself. */
    server: IServerEvidence;
}

/** A rule that explains a single outage. */
export interface IOutageRule {
    /**
     * Decides whether this rule explains the outage.
     *
     * @param {IOutageContext} ctx - Everything known about the outage.
     * @returns {IDiagnosis | null} A diagnosis, or null to let the next rule try.
     */
    evaluate: (ctx: IOutageContext) => IDiagnosis | null;

    /** Stable identifier, quoted in the report so a diagnosis can be traced back to its reasoning. */
    id: string;
}

/** A rule that draws a conclusion from comparing scenarios with each other. */
export interface IRunRule {
    /**
     * Decides whether this rule has something to say about the run as a whole.
     *
     * @param {readonly IScenarioReport[]} scenarios - Every scenario that ran.
     * @returns {IDiagnosis | null} A diagnosis, or null.
     */
    evaluate: (scenarios: readonly IScenarioReport[]) => IDiagnosis | null;

    id: string;
}

/**
 * The health points that fall inside an outage window.
 *
 * @param {IOutageContext} ctx - The context.
 * @returns {IHealthPoint[]} The points.
 */
function pointsDuring(ctx: IOutageContext): IHealthPoint[] {
    const endMs = ctx.outage.endMs ?? Number.MAX_SAFE_INTEGER;

    return ctx.health.points.filter(point => point.tMs >= ctx.outage.startMs && point.tMs <= endMs);
}

/**
 * The faults that were active during the outage.
 *
 * @param {IOutageContext} ctx - The context.
 * @returns {IFaultExecution[]} The faults.
 */
function activeFaults(ctx: IOutageContext): IFaultExecution[] {
    return ctx.faults.filter(fault => ctx.outage.activeFaultIds.includes(fault.id));
}

/**
 * Active faults of the given types that could affect the outage's participant.
 *
 * @param {IOutageContext} ctx - The context.
 * @param {readonly string[]} types - Fault types of interest.
 * @returns {IFaultExecution[]} The faults.
 */
function activeAffecting(ctx: IOutageContext, types: readonly string[]): IFaultExecution[] {
    return activeFaults(ctx).filter(fault =>
        types.includes(fault.type) && fault.affectedParticipants.includes(ctx.outage.participant));
}

/**
 * Active faults of the given types that affect other participants but not this one.
 *
 * @param {IOutageContext} ctx - The context.
 * @param {readonly string[]} types - Fault types of interest.
 * @returns {IFaultExecution[]} The faults.
 */
function activeElsewhere(ctx: IOutageContext, types: readonly string[]): IFaultExecution[] {
    return activeFaults(ctx).filter(fault =>
        types.includes(fault.type) && !fault.affectedParticipants.includes(ctx.outage.participant));
}

/**
 * Whether the transport carried no media for the whole outage.
 *
 * @param {IHealthPoint[]} points - The points during the outage.
 * @returns {boolean} True when ICE was never in a usable state.
 */
function transportDead(points: readonly IHealthPoint[]): boolean {
    return points.length > 0
        && points.every(point => point.iceConnectionState === undefined
            || DEAD_ICE_STATES.includes(point.iceConnectionState));
}

/**
 * How many participants had an outage of the same media kind at roughly the same time.
 *
 * @param {IOutageContext} ctx - The context.
 * @param {number} toleranceMs - How far apart two starts may be and still count as concurrent.
 * @returns {Set<string>} The participants involved, including the one being explained.
 */
function concurrentlyAffected(ctx: IOutageContext, toleranceMs = 5_000): Set<string> {
    const affected = new Set<string>([ ctx.outage.participant ]);

    for (const other of ctx.outages) {
        if (other.mediaKind === ctx.outage.mediaKind
                && Math.abs(other.startMs - ctx.outage.startMs) <= toleranceMs) {
            affected.add(other.participant);
        }
    }

    return affected;
}

/**
 * Builds a diagnosis for the outage in context.
 *
 * @param {IOutageContext} ctx - The context.
 * @param {string} ruleId - The rule that fired.
 * @param {object} fields - Component, confidence, wording and evidence.
 * @returns {IDiagnosis} The diagnosis.
 */
function diagnose(
        ctx: IOutageContext,
        ruleId: string,
        fields: {
            component: Component;
            confidence: Confidence;
            evidence: IEvidence[];
            explanation: string;
            remediation: string;
        }): IDiagnosis {
    return {
        component: fields.component,
        confidence: fields.confidence,
        evidence: [
            {
                detail: `${ctx.outage.mediaKind} unusable for ${Math.round(ctx.outage.durationMs / 100) / 10}s`,
                atMs: ctx.outage.startMs,
                signal: 'outage.duration',
                value: ctx.outage.durationMs
            },
            ...fields.evidence
        ],
        explanation: fields.explanation,
        outageIds: [ ctx.outage.id ],
        remediation: fields.remediation,
        ruleId,
        scenarioIds: [ ctx.scenarioId ]
    };
}

/**
 * Summarises a fault for use in an explanation.
 *
 * @param {IFaultExecution} fault - The fault.
 * @returns {string} A short description.
 */
function faultLabel(fault: IFaultExecution): string {
    const params = Object.entries(fault.params).map(([ key, value ]) => `${key}=${value}`).join(' ');

    return `${fault.type}(${fault.target}${params ? ` ${params}` : ''})`;
}

/**
 * Evidence entries describing the faults that were active.
 *
 * @param {readonly IFaultExecution[]} faults - The faults.
 * @returns {IEvidence[]} The evidence.
 */
function faultEvidence(faults: readonly IFaultExecution[]): IEvidence[] {
    return faults.map(fault => ({
        atMs: fault.injectedAtMs ?? undefined,
        detail: `healed at ${fault.healedAtMs ?? 'never'}`,
        signal: `fault.${fault.type}`,
        value: faultLabel(fault)
    }));
}

/**
 * The ordered rules that explain a single outage.
 *
 * Order is significant: the first rule that fires owns the attribution, so the list runs from the most
 * specific signature to the least. Each rule is written to fire on *evidence* first and to treat an
 * injected fault as corroboration, which means the same rules also diagnose a deployment that is
 * genuinely broken rather than only the faults this harness injected.
 */
export const OUTAGE_RULES: IOutageRule[] = [
    {
        id: 'CLIENT_NIC_DOWN',
        evaluate(ctx) {
            const faults = activeAffecting(ctx, [ 'nic_down' ]);
            const points = pointsDuring(ctx);
            const group = ctx.participants.find(p => p.name === ctx.outage.participant)?.clientGroup;
            const groupMembers = ctx.participants.filter(p => p.clientGroup === group).map(p => p.name);
            const outsiders = ctx.participants.filter(p => p.clientGroup !== group).map(p => p.name);
            const affected = concurrentlyAffected(ctx);
            const wholeGroupOut = groupMembers.length > 0 && groupMembers.every(name => affected.has(name));

            // The signature is "this group and nothing else", which only carries information when there
            // is something else to compare against. Without participants outside the group, a dead
            // transport is equally consistent with the bridge being unreachable or signalling being
            // down, and claiming a client network fault would crowd out the correct diagnosis.
            const localisedToGroup = outsiders.length > 0
                && wholeGroupOut
                && outsiders.every(name => !affected.has(name));

            if (faults.length === 0 && !(transportDead(points) && localisedToGroup)) {
                return null;
            }

            return diagnose(ctx, this.id, {
                component: 'client-network',
                confidence: faults.length > 0 ? 'high' : 'medium',
                evidence: [
                    ...faultEvidence(faults),
                    {
                        detail: 'no ICE state during the outage allowed media to flow',
                        signal: 'transport.iceConnectionState',
                        value: points[0]?.iceConnectionState ?? null
                    },
                    {
                        detail: `every participant in client group ${group} lost media, and no others did`,
                        signal: 'outage.scope',
                        value: [ ...affected ].sort().join(',')
                    }
                ],
                explanation: faults.length > 0
                    ? `The network interface of client group ${group} was taken down, so these `
                        + 'participants were disconnected from the deployment entirely.'
                    : `Every participant in client group ${group} lost ${ctx.outage.mediaKind} at the same `
                        + 'moment while no other participant did, and their transport carried nothing. That is '
                        + 'the signature of the clients losing network connectivity, not of a server problem.',
                remediation: 'Look at connectivity on the client side: the host network, the container network, '
                    + 'or anything between the client and the deployment. Server components are exonerated here '
                    + 'because participants elsewhere were unaffected.'
            });
        }
    },
    {
        id: 'SIGNALLING_TRANSPORT_DOWN',
        evaluate(ctx) {
            const faults = activeAffecting(ctx, [ 'websocket_interrupt' ]);
            const points = pointsDuring(ctx);
            const knownStates = points.filter(point => point.signallingConnected !== undefined);
            const downCount = knownStates.filter(point => point.signallingConnected === false).length;
            const mostlyDown = knownStates.length > 0 && downCount / knownStates.length > 0.5;

            if (faults.length === 0 && !mostlyDown) {
                return null;
            }

            const injected = faults.length > 0;

            return diagnose(ctx, this.id, {
                // An injected interruption is by definition a client-side transport failure. Without
                // one, a signalling connection that dropped on its own points at the XMPP path.
                component: injected ? 'client-network' : 'prosody',
                confidence: injected ? 'high' : 'medium',
                evidence: [
                    ...faultEvidence(faults),
                    {
                        detail: `${downCount} of ${knownStates.length} samples reported signalling down`,
                        signal: 'signalling.connected',
                        value: false
                    },
                    {
                        detail: 'transport state while signalling was down',
                        signal: 'transport.iceConnectionState',
                        value: points[0]?.iceConnectionState ?? null
                    }
                ],
                explanation: injected
                    ? 'The signalling transport was taken offline for this participant. Media does not travel '
                        + 'over that transport, so it should have continued uninterrupted; the fact that '
                        + `${ctx.outage.mediaKind} stopped means the client did not ride out the signalling loss.`
                    : 'The XMPP signalling connection went down on its own and media stopped with it.',
                remediation: injected
                    ? 'Investigate why media did not survive a signalling interruption: ICE consent freshness, '
                        + 'the bridge channel falling back correctly, and whether the client tears media down on '
                        + 'a signalling error when it does not need to.'
                    : 'Check the XMPP WebSocket path: Prosody itself, and the nginx proxying of '
                        + '/xmpp-websocket in the web container, including idle timeouts and upgrade headers.'
            });
        }
    },
    {
        id: 'CLIENT_CPU_SATURATED',
        evaluate(ctx) {
            const faults = activeAffecting(ctx, [ 'cpu_throttle' ]);
            const points = pointsDuring(ctx);

            if (faults.length === 0 || points.length === 0) {
                return null;
            }

            const worstFps = Math.min(...points.map(point => point.peakVideoFramesPerSecond));
            const stillConnected = points.some(point =>
                point.iceConnectionState !== undefined && !DEAD_ICE_STATES.includes(point.iceConnectionState));

            return diagnose(ctx, this.id, {
                component: 'client-cpu',
                confidence: 'high',
                evidence: [
                    ...faultEvidence(faults),
                    {
                        detail: 'lowest inbound frame rate during the outage',
                        signal: 'inbound.video.framesPerSecond',
                        value: Math.round(worstFps * 10) / 10
                    },
                    {
                        detail: stillConnected
                            ? 'the transport stayed connected, so the network was not the constraint'
                            : 'the transport also went down, so this may be more than CPU',
                        signal: 'transport.connected',
                        value: stillConnected
                    }
                ],
                explanation: 'This participant\'s browser was CPU throttled. The transport kept working, so the '
                    + 'interruption came from the client being unable to keep up rather than from the network '
                    + 'or the deployment.',
                remediation: ctx.outage.mediaKind === 'audio'
                    ? 'Audio should survive CPU pressure: it costs very little to encode and decode. Losing it '
                        + 'suggests the client is not prioritising audio over video under load.'
                    : 'Expected under heavy CPU pressure, provided the client sheds video resolution and frame '
                        + 'rate rather than stalling. Check that degradation preference and adaptivity are active.'
            });
        }
    },
    {
        id: 'BRIDGE_RESTARTED',
        evaluate(ctx) {
            const faults = activeFaults(ctx).filter(fault => fault.type === 'jvb_restart');
            const endMs = ctx.outage.endMs ?? Number.MAX_SAFE_INTEGER;
            const gap = ctx.server.bridgeHealthGaps.find(
                candidate => candidate.startMs <= endMs && ctx.outage.startMs <= (candidate.endMs ?? endMs));

            if (faults.length === 0 && !gap) {
                return null;
            }

            // A bridge that came back while the conference stayed broken shifts the blame: allocating a
            // conference on a healthy bridge and re-inviting the clients is Jicofo's job.
            const bridgeBack = gap?.endMs ?? null;
            const clientsStranded = bridgeBack !== null && ctx.outage.endMs === null;

            return diagnose(ctx, this.id, {
                component: clientsStranded ? 'jicofo' : 'jvb',
                confidence: faults.length > 0 ? 'high' : 'medium',
                evidence: [
                    ...faultEvidence(faults),
                    {
                        atMs: gap?.startMs,
                        detail: `bridge health returned at ${bridgeBack ?? 'never'}`,
                        signal: 'jvb.health',
                        value: false
                    },
                    {
                        detail: 'bridge restarts during this scenario',
                        signal: 'jvb.restartCount',
                        value: ctx.server.bridgeRestartCount
                    }
                ],
                explanation: clientsStranded
                    ? 'The bridge went away and came back healthy, but this participant never got media again. '
                        + 'Re-establishing the conference after a bridge is replaced is Jicofo\'s responsibility.'
                    : 'The bridge was unavailable, so media stopped for everyone using it. The conference is '
                        + 'expected to be re-established once a healthy bridge is available again.',
                remediation: clientsStranded
                    ? 'Check Jicofo: whether it noticed the bridge leaving the brewery MUC, selected a healthy '
                        + 'bridge, and re-invited every participant. Look for stale conference state.'
                    : 'Expected while a bridge is restarting. What matters is the recovery time; if that is too '
                        + 'long, look at the brewery MUC presence interval and Jicofo\'s bridge selection.'
            });
        }
    },
    {
        id: 'CONFERENCE_SESSION_LOST',
        evaluate(ctx) {
            const points = pointsDuring(ctx);

            // No ICE state at all means there is no peer connection, which is a different thing from a
            // peer connection whose ICE failed: the client is not attempting to carry media, it has no
            // session to carry it on. Distinguishing the two is what makes this rule safe to run ahead
            // of the media-path rules.
            //
            // Judged on how the outage *ended* rather than on every sample in it. An interruption
            // typically begins while the old session is still in place and only later loses it
            // altogether, so requiring the whole window to be session-less would never match the case
            // this rule exists for.
            const tail = points.slice(-SESSION_LOSS_TAIL_POINTS);
            const noSession = tail.length >= SESSION_LOSS_TAIL_POINTS
                && tail.every(point => point.iceConnectionState === undefined && point.p2pActive !== true);

            if (!noSession) {
                return null;
            }

            const active = activeFaults(ctx);
            const affected = concurrentlyAffected(ctx);
            const everyone = affected.size >= Math.max(ctx.participants.length - 1, 1);

            // While a fault is still in place, losing the session is a plausible consequence of it. The
            // finding here is a session that stayed gone after everything had been put back.
            if (active.some(fault => fault.healedAtMs === null) || !everyone) {
                return null;
            }

            return diagnose(ctx, this.id, {
                component: 'jicofo',
                confidence: 'medium',
                evidence: [
                    ...faultEvidence(active),
                    {
                        detail: 'no peer connection existed at any point during the outage',
                        signal: 'transport.iceConnectionState',
                        value: null
                    },
                    {
                        detail: `${affected.size} of ${ctx.participants.length} participants lost their session`,
                        signal: 'outage.scope',
                        value: [ ...affected ].sort().join(',')
                    },
                    {
                        detail: 'conferences the bridge reported at the end of the scenario',
                        signal: 'jvb.conferences',
                        value: ctx.server.bridgeStats.at(-1)?.conferences ?? null
                    },
                    {
                        detail: 'bridge restarts during this scenario',
                        signal: 'jvb.restartCount',
                        value: ctx.server.bridgeRestartCount
                    }
                ],
                explanation: 'Every participant ended up with no media session at all, and stayed that way '
                    + 'after the faults had been withdrawn. The clients are not failing to connect — they '
                    + 'have nothing to connect with, which means the conference was never re-established.',
                remediation: 'Check Jicofo: whether it re-invited the participants after the disruption, and '
                    + 'whether it still holds stale conference state. Look for repeated session-terminate or '
                    + 'failed re-invite sequences in the Jicofo log, and check whether the clients gave up '
                    + 'reconnecting after too many attempts.'
            });
        }
    },
    {
        id: 'BRIDGE_MEDIA_PATH_BLOCKED',
        evaluate(ctx) {
            const points = pointsDuring(ctx);
            const usingP2P = points.some(point => point.p2pActive === true);

            if (usingP2P || !transportDead(points)) {
                return null;
            }

            const faults = activeFaults(ctx).filter(fault => fault.type === 'udp_block');
            const affected = concurrentlyAffected(ctx);
            const everyone = affected.size >= Math.max(ctx.participants.length - 1, 1);

            if (faults.length === 0 && !everyone) {
                return null;
            }

            const port = faults[0]?.params.port ?? 10_000;
            const relaySeen = ctx.health.points.some(point => point.usableAudioStreams > 0)
                && points.some(point => point.iceConnectionState === 'connected');

            return diagnose(ctx, this.id, {
                component: 'jvb',
                confidence: faults.length > 0 ? 'high' : 'medium',
                evidence: [
                    ...faultEvidence(faults),
                    {
                        detail: 'ICE never reached a state in which media could flow',
                        signal: 'transport.iceConnectionState',
                        value: points[0]?.iceConnectionState ?? null
                    },
                    {
                        detail: `${affected.size} of ${ctx.participants.length} participants lost media together`,
                        signal: 'outage.scope',
                        value: [ ...affected ].sort().join(',')
                    },
                    {
                        detail: 'no relayed candidate carried media, so there was no fallback path',
                        signal: 'transport.usingTurn',
                        value: relaySeen
                    },
                    {
                        detail: 'conferences the bridge reported while the media path was down',
                        signal: 'jvb.conferences',
                        value: ctx.server.bridgeStats.at(-1)?.conferences ?? null
                    }
                ],
                explanation: `Media could not cross the bridge on UDP/${port} while signalling was working, so the `
                    + 'conference formed and then carried nothing. Every participant on the bridge was affected '
                    + 'at once, which rules out any individual client.',
                remediation: `Open UDP/${port} to the bridge in both directions and confirm JVB_ADVERTISE_IPS `
                    + 'names an address the clients can actually reach. With no TURN server configured there is '
                    + 'no fallback, so configure one if clients may be behind restrictive firewalls.'
            });
        }
    },
    {
        id: 'PEER_UPLINK_DEGRADED',
        evaluate(ctx) {
            const elsewhere = activeElsewhere(ctx, DEGRADING_FAULT_TYPES)
                .filter(fault => fault.scope === 'client-group');

            if (elsewhere.length === 0 || activeAffecting(ctx, DEGRADING_FAULT_TYPES).length > 0) {
                return null;
            }

            const points = pointsDuring(ctx);
            const worstPoint = points[0];

            return diagnose(ctx, this.id, {
                component: 'client-network',
                confidence: 'high',
                evidence: [
                    ...faultEvidence(elsewhere),
                    {
                        detail: 'usable versus expected inbound streams during the outage',
                        signal: `inbound.${ctx.outage.mediaKind}.usableStreams`,
                        value: ctx.outage.mediaKind === 'audio'
                            ? `${worstPoint?.usableAudioStreams ?? 0}/${worstPoint?.expectedAudioStreams ?? 0}`
                            : `${worstPoint?.usableVideoStreams ?? 0}/${worstPoint?.expectedVideoStreams ?? 0}`
                    },
                    {
                        detail: 'this participant\'s own transport was healthy',
                        signal: 'transport.iceConnectionState',
                        value: worstPoint?.iceConnectionState ?? null
                    }
                ],
                explanation: 'This participant\'s own network and transport were fine; what it lost was the stream '
                    + `of a peer whose uplink was impaired (${elsewhere.map(faultLabel).join(', ')}). The outage `
                    + 'is recorded against the receiver, but the cause sits with the sender.',
                remediation: 'Investigate the uplink of the impaired client group rather than this participant. '
                    + 'If the sender is expected to have a poor uplink, check that it drops resolution and rate '
                    + 'far enough to stay watchable instead of delivering an unusable stream.'
            });
        }
    },
    {
        id: 'CLIENT_NETWORK_DEGRADED',
        evaluate(ctx) {
            const faults = activeAffecting(ctx, DEGRADING_FAULT_TYPES);

            if (faults.length === 0) {
                return null;
            }

            const points = pointsDuring(ctx);

            return diagnose(ctx, this.id, {
                component: 'client-network',
                confidence: 'high',
                evidence: [
                    ...faultEvidence(faults),
                    {
                        detail: 'best inbound audio packet rate during the outage',
                        signal: 'inbound.audio.packetsPerSecond',
                        value: Math.round(Math.max(...points.map(p => p.peakAudioPacketsPerSecond), 0))
                    },
                    {
                        detail: 'best inbound frame rate during the outage',
                        signal: 'inbound.video.framesPerSecond',
                        value: Math.round(Math.max(...points.map(p => p.peakVideoFramesPerSecond), 0) * 10) / 10
                    }
                ],
                explanation: `This participant's link was impaired (${faults.map(faultLabel).join(', ')}) and its `
                    + `${ctx.outage.mediaKind} did not survive it.`,
                remediation: ctx.outage.mediaKind === 'audio'
                    ? 'Audio is expected to survive this level of impairment. Check that Opus redundancy is '
                        + 'enabled and that audio is not being starved by video on a constrained link.'
                    : 'Acceptable if the impairment is severe, provided video recovers promptly afterwards. '
                        + 'Check that the encoder reduces resolution and rate rather than stalling.'
            });
        }
    },
    {
        id: 'BRIDGE_DOWNLINK_DEGRADED',
        evaluate(ctx) {
            const faults = activeFaults(ctx).filter(
                fault => fault.scope === 'bridge' && DEGRADING_FAULT_TYPES.includes(fault.type));

            if (faults.length === 0) {
                return null;
            }

            return diagnose(ctx, this.id, {
                component: 'jvb',
                confidence: 'high',
                evidence: [
                    ...faultEvidence(faults),
                    {
                        detail: 'participants that lost media at the same time',
                        signal: 'outage.scope',
                        value: [ ...concurrentlyAffected(ctx) ].sort().join(',')
                    }
                ],
                explanation: 'The bridge\'s outbound link was impaired, which degrades what every participant '
                    + `receives at once. This participant's ${ctx.outage.mediaKind} did not survive it.`,
                remediation: 'Check capacity and quality of the bridge\'s network path, and that the bridge is '
                    + 'signalling congestion so clients reduce what they ask for.'
            });
        }
    },
    {
        id: 'UNDIAGNOSED',
        evaluate(ctx) {
            const points = pointsDuring(ctx);
            const faults = activeFaults(ctx);

            return diagnose(ctx, this.id, {
                component: 'unknown',
                confidence: 'low',
                evidence: [
                    ...faultEvidence(faults),
                    {
                        detail: 'ICE state at the start of the outage',
                        signal: 'transport.iceConnectionState',
                        value: points[0]?.iceConnectionState ?? null
                    },
                    {
                        detail: 'signalling state at the start of the outage',
                        signal: 'signalling.connected',
                        value: points[0]?.signallingConnected ?? null
                    },
                    {
                        detail: 'participants that lost media at the same time',
                        signal: 'outage.scope',
                        value: [ ...concurrentlyAffected(ctx) ].sort().join(',')
                    },
                    {
                        detail: 'usable inbound audio streams at the start of the outage',
                        signal: 'inbound.audio.usableStreams',
                        value: points[0]?.usableAudioStreams ?? null
                    },
                    {
                        detail: 'usable inbound video streams at the start of the outage',
                        signal: 'inbound.video.usableStreams',
                        value: points[0]?.usableVideoStreams ?? null
                    }
                ],
                explanation: 'No rule matched this outage. The evidence above is everything the harness observed; '
                    + 'it is reported rather than guessed at, because a confident wrong attribution costs more '
                    + 'than an honest gap.',
                remediation: 'Inspect the participant\'s log next to the report and the deployment logs for the '
                    + 'same window. If a recognisable signature emerges, add a rule for it in '
                    + 'tests/chaos/analysis/rules.ts so the next occurrence is diagnosed automatically.'
            });
        }
    }
];

/**
 * Whether a scenario's fault-free baseline was healthy for everyone.
 *
 * @param {IScenarioReport} scenario - The scenario.
 * @returns {boolean} True when every participant joined and had media before any fault was injected.
 */
function baselineHealthy(scenario: IScenarioReport): boolean {
    if (scenario.outcome === 'skipped') {
        return false;
    }

    const everyoneEstablished = scenario.participants.length > 0
        && scenario.participants.every(p => p.mediaEstablishedAtMs !== null && p.failure === undefined);
    const baselineOutage = scenario.outages.some(
        outage => outage.startMs < scenario.phases.baselineEndMs);

    return everyoneEstablished && !baselineOutage;
}

/**
 * Rules that only become visible when scenarios are compared with each other.
 *
 * A single scenario cannot tell "the bridge is unreachable" from "this deployment is broken"; two
 * scenarios at different sizes can, because a two-person call does not use the bridge at all.
 */
export const RUN_RULES: IRunRule[] = [
    {
        id: 'BRIDGE_UNREACHABLE_AT_SCALE',
        evaluate(scenarios) {
            const small = scenarios.filter(s => s.config.participants <= 2 && s.outcome !== 'skipped');
            const large = scenarios.filter(s => s.config.participants >= 3 && s.outcome !== 'skipped');

            if (small.length === 0 || large.length === 0) {
                return null;
            }

            const smallHealthy = small.filter(baselineHealthy);
            const largeBroken = large.filter(s => !baselineHealthy(s));

            if (smallHealthy.length !== small.length || largeBroken.length === 0) {
                return null;
            }

            const p2pConfirmed = smallHealthy.every(s => s.config.p2pEnabled);

            return {
                component: 'jvb',
                confidence: p2pConfirmed ? 'high' : 'medium',
                evidence: [
                    {
                        detail: 'two participant conferences were healthy before any fault was injected',
                        signal: 'scenario.baselineHealthy',
                        value: smallHealthy.map(s => s.config.id).join(',')
                    },
                    {
                        detail: 'conferences of three or more were not',
                        signal: 'scenario.baselineUnhealthy',
                        value: largeBroken.map(s => s.config.id).join(',')
                    },
                    {
                        detail: p2pConfirmed
                            ? 'the healthy conferences ran peer-to-peer and never used the bridge'
                            : 'the healthy conferences were not confirmed to be peer-to-peer',
                        signal: 'scenario.p2pEnabled',
                        value: p2pConfirmed
                    }
                ],
                explanation: 'Two participants worked but three or more did not. A two-person call is '
                    + 'peer-to-peer and never touches the bridge, whereas any larger conference must go through '
                    + 'it. Signalling is therefore working — the conferences formed — and the media path through '
                    + 'the bridge is not.',
                outageIds: [],
                remediation: 'This is almost always the bridge\'s media port: open UDP/10000 to the bridge in '
                    + 'both directions, and make sure JVB_ADVERTISE_IPS (or the equivalent) publishes an address '
                    + 'the clients can reach rather than an internal one. Confirm the bridge registered with '
                    + 'Jicofo in the brewery MUC, then check for a NAT or firewall between clients and bridge.',
                ruleId: 'BRIDGE_UNREACHABLE_AT_SCALE',
                scenarioIds: [ ...smallHealthy, ...largeBroken ].map(s => s.config.id)
            };
        }
    },
    {
        id: 'SIGNALLING_LIMIT_AT_SCALE',
        evaluate(scenarios) {
            const ran = scenarios.filter(s => s.outcome !== 'skipped');
            const withJoinFailures = ran.filter(s => s.participants.some(p => p.joinedAtMs === null));

            if (withJoinFailures.length === 0) {
                return null;
            }

            const smallestFailing = Math.min(...withJoinFailures.map(s => s.config.participants));
            const cleanBelow = ran.filter(
                s => s.config.participants < smallestFailing && s.participants.every(p => p.joinedAtMs !== null));

            if (cleanBelow.length === 0) {
                return null;
            }

            return {
                component: 'prosody',
                confidence: 'medium',
                evidence: [
                    {
                        detail: 'participants failed to join only at and above this size',
                        signal: 'scenario.smallestFailingSize',
                        value: smallestFailing
                    },
                    {
                        detail: 'smaller conferences had every participant join',
                        signal: 'scenario.cleanBelow',
                        value: cleanBelow.map(s => s.config.id).join(',')
                    }
                ],
                explanation: 'Participants joined without trouble in smaller conferences but failed to join once '
                    + `the conference reached ${smallestFailing}. Joining is signalling, not media, so this is a `
                    + 'limit or a capacity problem in the signalling path rather than a media path fault.',
                outageIds: [],
                remediation: 'Check for a configured occupant limit (mod_muc_max_occupants), Prosody rate limits '
                    + 'on connections or stanzas, c2s connection limits, and file descriptor limits on the '
                    + 'Prosody and web containers. Jicofo\'s own participant limits are worth ruling out too.',
                ruleId: 'SIGNALLING_LIMIT_AT_SCALE',
                scenarioIds: [ ...cleanBelow, ...withJoinFailures ].map(s => s.config.id)
            };
        }
    }
];
