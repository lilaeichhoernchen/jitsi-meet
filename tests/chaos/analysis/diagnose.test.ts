import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { aFault, aParticipant, aScenario, aScenarioReport, aServerEvidence } from '../fixtures';
import { IFaultExecution, IOutage, IParticipantReport } from '../types';

import { diagnoseRun, diagnoseScenario } from './diagnose';
import { IHealthPoint, IParticipantHealth } from './health';

/**
 * A health timeline whose points all share the same state.
 *
 * @param {string} participant - The participant name.
 * @param {Partial<IHealthPoint>} state - The state every point should report.
 * @returns {IParticipantHealth} The timeline.
 */
function flatTimeline(participant: string, state: Partial<IHealthPoint> = {}): IParticipantHealth {
    const points: IHealthPoint[] = [];

    for (let second = 5; second <= 12; second++) {
        points.push({
            audioOk: false,
            expectedAudioStreams: 1,
            expectedVideoStreams: 1,
            iceConnectionState: 'disconnected',
            p2pActive: false,
            peakAudioPacketsPerSecond: 0,
            peakVideoFramesPerSecond: 0,
            sendAudioOk: true,
            sendVideoOk: true,
            signallingConnected: true,
            tMs: second * 1_000,
            usableAudioStreams: 0,
            usableVideoStreams: 0,
            videoOk: false,
            ...state
        });
    }

    return {
        firstHealthyMs: 1_000,
        participant,
        points,
        role: 'sender'
    };
}

/**
 * An interruption spanning the timeline built by `flatTimeline`.
 *
 * @param {string} participant - The participant name.
 * @param {readonly string[]} activeFaultIds - Faults active during it.
 * @returns {IOutage} The interruption.
 */
function anOutage(participant: string, activeFaultIds: readonly string[]): IOutage {
    return {
        activeFaultIds: [ ...activeFaultIds ],
        durationMs: 8_000,
        endMs: 13_000,
        id: `test-${participant}-audio-1`,
        mediaKind: 'audio',
        overBudget: true,
        participant,
        recoveryMs: 1_000,
        startMs: 5_000
    };
}

/**
 * Runs the diagnosis engine over a single interruption.
 *
 * @param {object} input - The interruption, the faults and the participants involved.
 * @returns {ReturnType<typeof diagnoseScenario>} The diagnoses.
 */
function diagnoseOne(input: {
    faults?: IFaultExecution[];
    health?: IParticipantHealth;
    outages?: IOutage[];
    participants?: IParticipantReport[];
    server?: ReturnType<typeof aServerEvidence>;
}) {
    const health = input.health ?? flatTimeline('p01');
    const outages = input.outages ?? [ anOutage('p01', input.faults?.map(fault => fault.id) ?? []) ];

    return diagnoseScenario({
        faults: input.faults ?? [],
        healthByParticipant: new Map([ [ health.participant, health ] ]),
        outages,
        participants: input.participants ?? [ aParticipant('p01') ],
        scenario: aScenario({
            participants: 1,
            senders: 2
        }),
        server: input.server ?? aServerEvidence()
    });
}

describe('diagnoseScenario', () => {
    it('blames the client network when its interface was taken down', () => {
        const [ diagnosis ] = diagnoseOne({
            faults: [ aFault({
                affectedParticipants: [ 'p01' ],
                type: 'nic_down'
            }) ]
        });

        assert.equal(diagnosis.ruleId, 'CLIENT_NIC_DOWN');
        assert.equal(diagnosis.component, 'client-network');
        assert.equal(diagnosis.confidence, 'high');
    });

    it('blames the signalling transport when it was taken offline, and says media should have survived', () => {
        const [ diagnosis ] = diagnoseOne({
            faults: [ aFault({
                affectedParticipants: [ 'p01' ],
                impact: {
                    allowsAudioOutage: false,
                    allowsVideoOutage: false,
                    recoveryBudgetMs: 20_000
                },
                scope: 'participant',
                target: 'p01',
                type: 'websocket_interrupt'
            }) ]
        });

        assert.equal(diagnosis.ruleId, 'SIGNALLING_TRANSPORT_DOWN');
        assert.match(diagnosis.explanation, /should have continued|did not ride out/i);
    });

    it('blames Prosody when signalling dropped with no fault to explain it', () => {
        const [ diagnosis ] = diagnoseOne({
            health: flatTimeline('p01', { signallingConnected: false })
        });

        assert.equal(diagnosis.ruleId, 'SIGNALLING_TRANSPORT_DOWN');
        assert.equal(diagnosis.component, 'prosody');
    });

    it('blames client CPU when the browser was throttled and the transport stayed up', () => {
        const [ diagnosis ] = diagnoseOne({
            faults: [ aFault({
                affectedParticipants: [ 'p01' ],
                params: { rate: 6 },
                scope: 'participant',
                target: 'p01',
                type: 'cpu_throttle'
            }) ],
            health: flatTimeline('p01', { iceConnectionState: 'connected' })
        });

        assert.equal(diagnosis.ruleId, 'CLIENT_CPU_SATURATED');
        assert.equal(diagnosis.component, 'client-cpu');
    });

    it('blames Jicofo when every participant ends up with no session at all', () => {
        // Distinct from a failed media path: there is no peer connection to fail, so the conference was
        // never re-established after the disruption.
        const health = flatTimeline('p01', { iceConnectionState: undefined });
        const [ diagnosis ] = diagnoseScenario({
            faults: [ aFault({
                affectedParticipants: [ 'p01' ],
                healedAtMs: 4_000,
                scope: 'bridge',
                target: 'bridge',
                type: 'udp_block'
            }) ],
            healthByParticipant: new Map([ [ 'p01', health ] ]),
            outages: [ anOutage('p01', [ 'f01' ]) ],
            participants: [ aParticipant('p01') ],
            scenario: aScenario({
                participants: 1,
                senders: 2
            }),
            server: aServerEvidence()
        });

        assert.equal(diagnosis.ruleId, 'CONFERENCE_SESSION_LOST');
        assert.equal(diagnosis.component, 'jicofo');
        assert.match(diagnosis.remediation, /re-invited|stale conference state/i);
    });

    it('blames the bridge media path when the transport never carried anything', () => {
        const [ diagnosis ] = diagnoseOne({
            faults: [ aFault({
                affectedParticipants: [ 'p01' ],
                params: { port: 10_000 },
                scope: 'bridge',
                target: 'bridge',
                type: 'udp_block'
            }) ]
        });

        assert.equal(diagnosis.ruleId, 'BRIDGE_MEDIA_PATH_BLOCKED');
        assert.equal(diagnosis.component, 'jvb');
        assert.match(diagnosis.remediation, /UDP\/10000/);
    });

    it('does not blame the bridge for a conference running peer-to-peer', () => {
        // No media crosses the bridge in a peer-to-peer call, so blaming it would be wrong however
        // dead the transport looks.
        const [ diagnosis ] = diagnoseOne({
            health: flatTimeline('p01', { p2pActive: true })
        });

        assert.notEqual(diagnosis.ruleId, 'BRIDGE_MEDIA_PATH_BLOCKED');
    });

    it('blames Jicofo when the bridge came back but the client never did', () => {
        const outage = {
            ...anOutage('p01', [ 'f01' ]),

            // Never recovered.
            endMs: null
        };
        const [ diagnosis ] = diagnoseOne({
            faults: [ aFault({
                affectedParticipants: [ 'p01' ],
                scope: 'bridge',
                target: 'bridge',
                type: 'jvb_restart'
            }) ],
            outages: [ outage ],
            server: aServerEvidence({
                bridgeHealthGaps: [ {
                    endMs: 9_000,
                    startMs: 5_000
                } ],
                bridgeRestartCount: 1
            })
        });

        assert.equal(diagnosis.ruleId, 'BRIDGE_RESTARTED');
        assert.equal(diagnosis.component, 'jicofo', 'a healthy bridge with stranded clients is Jicofo\'s job');
    });

    it('blames the impaired peer when a receiver lost a sender whose uplink was degraded', () => {
        const [ diagnosis ] = diagnoseOne({
            faults: [ aFault({
                // The fault is on somebody else's container, not on the participant reporting the loss.
                affectedParticipants: [ 'p02' ],
                params: {
                    direction: 'uplink',
                    lossPct: 14
                },
                scope: 'client-group',
                target: '2',
                type: 'packet_loss'
            }) ],
            health: flatTimeline('p01', { iceConnectionState: 'connected' })
        });

        assert.equal(diagnosis.ruleId, 'PEER_UPLINK_DEGRADED');
        assert.match(diagnosis.explanation, /cause sits with the sender/i);
    });

    it('admits when it cannot explain an interruption instead of guessing', () => {
        const [ diagnosis ] = diagnoseOne({
            health: flatTimeline('p01', {
                iceConnectionState: 'connected',
                p2pActive: true
            })
        });

        assert.equal(diagnosis.ruleId, 'UNDIAGNOSED');
        assert.equal(diagnosis.component, 'unknown');
        assert.equal(diagnosis.confidence, 'low');
        assert.ok(diagnosis.evidence.length > 3, 'the evidence is reported so a human can take over');
    });

    it('merges interruptions that share a conclusion into one finding', () => {
        const fault = aFault({
            affectedParticipants: [ 'p01', 'p02' ],
            type: 'nic_down'
        });
        const first = flatTimeline('p01');
        const second = flatTimeline('p02');
        const diagnoses = diagnoseScenario({
            faults: [ fault ],
            healthByParticipant: new Map([ [ 'p01', first ], [ 'p02', second ] ]),
            outages: [ anOutage('p01', [ 'f01' ]), anOutage('p02', [ 'f01' ]) ],
            participants: [ aParticipant('p01'), aParticipant('p02') ],
            scenario: aScenario({
                participants: 2,
                senders: 2
            }),
            server: aServerEvidence()
        });

        assert.equal(diagnoses.length, 1, 'one cause, one finding');
        assert.equal(diagnoses[0].outageIds.length, 2, 'covering both interruptions');
    });
});

describe('diagnoseRun', () => {
    it('concludes the bridge is unreachable when two participants work and three do not', () => {
        // This is the signature the suite exists to catch: signalling works, so the conferences form,
        // but only the larger one needs the bridge.
        const two = aScenarioReport({
            config: aScenario({
                id: 'tier-02',
                p2pEnabled: true,
                participants: 2,
                senders: 2
            })
        });
        const three = aScenarioReport({
            config: aScenario({
                id: 'tier-03',
                participants: 3,
                senders: 3
            }),
            outcome: 'fail',
            participants: [
                aParticipant('p01', { mediaEstablishedAtMs: null }),
                aParticipant('p02', { mediaEstablishedAtMs: null }),
                aParticipant('p03', { mediaEstablishedAtMs: null })
            ]
        });
        const diagnoses = diagnoseRun([ two, three ]);
        const found = diagnoses.find(d => d.ruleId === 'BRIDGE_UNREACHABLE_AT_SCALE');

        assert.ok(found, 'the cross-tier rule fired');
        assert.equal(found.component, 'jvb');
        assert.equal(found.confidence, 'high', 'high, because the healthy tier is confirmed peer-to-peer');
        assert.match(found.remediation, /UDP\/10000/);
        assert.deepEqual(found.scenarioIds.sort(), [ 'tier-02', 'tier-03' ]);
    });

    it('stays quiet when every tier is healthy', () => {
        const two = aScenarioReport({
            config: aScenario({
                id: 'tier-02',
                p2pEnabled: true,
                participants: 2
            })
        });
        const three = aScenarioReport({ config: aScenario({ id: 'tier-03' }) });

        assert.deepEqual(diagnoseRun([ two, three ]), []);
    });

    it('stays quiet when the small tier is broken too, since that is not a scale signature', () => {
        const two = aScenarioReport({
            config: aScenario({
                id: 'tier-02',
                p2pEnabled: true,
                participants: 2
            }),
            participants: [ aParticipant('p01', { mediaEstablishedAtMs: null }) ]
        });
        const three = aScenarioReport({
            config: aScenario({ id: 'tier-03' }),
            participants: [ aParticipant('p01', { mediaEstablishedAtMs: null }) ]
        });
        const diagnoses = diagnoseRun([ two, three ]);

        assert.equal(diagnoses.find(d => d.ruleId === 'BRIDGE_UNREACHABLE_AT_SCALE'), undefined);
    });

    it('points at signalling when participants only fail to join in larger conferences', () => {
        const two = aScenarioReport({
            config: aScenario({
                id: 'tier-02',
                participants: 2
            })
        });
        const ten = aScenarioReport({
            config: aScenario({
                id: 'tier-10',
                participants: 10
            }),
            participants: [ aParticipant('p01'), aParticipant('p09', { joinedAtMs: null }) ]
        });
        const found = diagnoseRun([ two, ten ]).find(d => d.ruleId === 'SIGNALLING_LIMIT_AT_SCALE');

        assert.ok(found, 'the join-limit rule fired');
        assert.equal(found.component, 'prosody');
        assert.match(found.remediation, /max_occupants|rate limit/i);
    });
});
