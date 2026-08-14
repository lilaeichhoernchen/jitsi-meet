# Jitsi chaos tests

Establishes conferences of several sizes against a Jitsi deployment, breaks things on a reproducible
schedule, decides whether each participant still has usable audio and video, and says **which
component** caused each interruption.

The functional suite in `tests/` answers "does this feature work". This suite answers the questions an
operator actually asks:

- Does audio survive 15% packet loss? 500ms of added latency? A bandwidth collapse?
- Does the conference come back after the bridge restarts, after UDP/10000 is blocked, after a client's
  network interface flaps?
- When a participant *does* lose media, where should someone look first?

Everything it concludes lands in `test-results/chaos/report.json`, described by
[`report/schema.json`](report/schema.json).

---

## Quick start

```bash
# Everything except the containers: typecheck, lint, unit tests.
npm run chaos:test

# Print what a run would inject, without starting anything. No Docker needed.
npm run chaos -- --dry-run --tiers 2,3,10

# The real thing. Brings up a Jitsi deployment and a browser fleet in Docker.
npm run chaos -- --tiers 2,3 --seed 1
```

Requirements for a real run: Docker with the Compose plugin, and enough machine. The harness estimates
what it needs and refuses to start if memory is short, because a starved browser fails in ways that
look exactly like a deployment fault:

| Tier | Browsers | Rough requirement |
| --- | --- | --- |
| 2 | 2 | 3GB, 3 cores |
| 3 | 3 | 4GB, 3 cores |
| 10 | 10 | 7GB, 5 cores |
| 25 | 25 | 13GB, 10 cores |

`--tiers 25` is defined but deliberately **not** in the default set. Run it explicitly, on a machine
that can take it. `CHAOS_SKIP_PREFLIGHT=true` overrides the check when you know what you are doing.

Full option list: `npm run chaos -- --help`. Environment variables: [`env.example`](env.example).

---

## How it works

```
host: the harness (Node)
  │  docker CLI ───────────► faults: tc / iptables / ip link / restart
  │  WebDriver over HTTP ──► browser sessions inside containers
  ▼
docker network "chaos" (10.77.0.0/24)
  ├── deployment:  web · prosody · jicofo · jvb        (static addresses)
  └── browsers:    chaos-client-1 … chaos-client-N     (Selenium Chromium, N sessions each)
```

Four decisions are worth knowing about, because they are what make the results trustworthy.

**Browsers run in containers.** Each container has its own network namespace, which is what makes real
`tc netem` impairment and a real interface flap possible. One container hosts several sessions
(`CHAOS_CLIENTS_PER_CONTAINER`, default 5), so a network fault affects a *group* of participants — the
report always names exactly which. CPU throttling and signalling interruption go through the DevTools
protocol and so are genuinely per-participant.

**Faults are applied from a sidecar.** Every network fault runs in a throwaway container that joins the
target's network namespace (`docker run --network container:<target> --cap-add NET_ADMIN`). Namespace
state outlives the sidecar, so the change sticks. This is not incidental: `jitsi/jvb` ships no `tc` and
the Selenium images ship no `iptables`, so there would be nothing to `exec`. It also keeps `NET_ADMIN`
out of the browser and bridge containers, and gives the injectors a single code path.

**Statistics are collected inside the page.** A small collector runs on an interval in each browser and
buffers `getStats()` readings; the harness drains the buffer every few seconds. This keeps a steady
cadence that host round trips could not guarantee, and — more importantly — it keeps recording while
the harness cannot reach the browser at all. That is exactly what the interface-down fault causes, and
it means the outage window is *measured* rather than inferred. Cumulative counters are stored rather
than rates, so a report can be re-analysed later without re-running the conference.

**Two participants is the control.** A two-person conference is peer-to-peer and never touches the
bridge; anything larger must go through it. Tier 2 therefore runs with P2P enabled and bridge faults
are skipped for it. That is not a gap — it is what makes the single most useful diagnosis possible (see
[the playbook](#troubleshooting-playbook)).

---

## The faults

| Fault | Applied as | Target | Severity range |
| --- | --- | --- | --- |
| `packet_loss` | `tc netem loss` | a browser container, or the bridge | 5–15% |
| `packet_latency` | `tc netem delay` | a browser container, or the bridge | 100–500ms, ±0–40ms |
| `bandwidth_limit` | `tc netem rate` | a browser container, or the bridge | 150–600 kbit/s |
| `udp_block` | `iptables DROP` both directions | the bridge | UDP/10000 |
| `nic_down` | `ip link set down` | a browser container | — |
| `jvb_restart` | `docker restart` | the bridge | — |
| `cpu_throttle` | `Emulation.setCPUThrottlingRate` | one participant | 4–8× slowdown |
| `websocket_interrupt` | `setNetworkConditions offline` | one participant | — |

Two of these deserve a note.

`websocket_interrupt` takes the browser's HTTP and WebSocket stack offline, which severs XMPP
signalling and the bridge channel. It does **not** touch media: Chrome's network emulation applies to
the URL request stack, and WebRTC does not use it. That is the point — a conference is supposed to ride
out a signalling blip with media intact, so this fault asserts that media *keeps flowing*, not merely
that signalling reconnects.

Impairment applies to the target interface's **egress**, so the direction depends on which end it is
applied to: on a browser container it degrades that client's uplink, which shows up as every *other*
participant losing that sender; on the bridge it degrades everyone's downlink at once. The scheduler
applies each impairment at both ends within a run, so both directions are covered. Ingress shaping
would need an `ifb` device and a `mirred` redirect, whose kernel module is not reliably present in CI,
and the two-ended approach is both more robust and more realistic.

### Scheduling

The schedule is derived entirely from `--seed` plus the tier list, so a report is a complete recipe for
the run that produced it — `npm run chaos -- --seed <n> --tiers <list>` reproduces it exactly.

`--duration-scale` scales fault durations and the gaps between them along with the phases, so a
shortened run is a proportionally smaller version of the full one rather than the same faults crammed
into less time. Use it to smoke-test the harness, not to grade a deployment: it also shrinks the number
of samples, and the availability objectives need enough of them to mean anything. At scale 1 a
tier-2 run has around a hundred steady-state samples, so one second of video freeze costs 1%; at scale
0.35 it has around twenty, and the same single blip costs 5% and breaches the 97% target on its own. The filler is also capped at half the window's fault capacity: a conference under
continuous disruption has no steady state to compare against and no quiet period to recover in, which
makes every interruption ambiguous.

Coverage comes first, chaos second. Every applicable fault type is placed once, at evenly spaced
anchors across the chaos window, before the remaining room is filled with additional random faults.
Randomness decides ordering, timing, severity and targets — never *whether* a fault type is tested. A
run that quietly stopped exercising the bridge would look identical to one that exercised it and
passed, so anything that could not be fitted is reported in `skippedFaultKinds` rather than dropped.

At most `CHAOS_MAX_CONCURRENT_FAULTS` (default 2) faults are ever active at once, and never two
identical faults on the same target, so an interruption stays attributable. Faults that overlap on one
interface are composed into a single `netem` qdisc — worst loss, summed delay, tightest rate.

---

## Is the media usable?

Judged per participant, per sampling interval, from `getStats()` deltas. Thresholds live in
[`analysis/health.ts`](analysis/health.ts):

| Signal | Threshold | Why |
| --- | --- | --- |
| Inbound audio packet rate | ≥ 20/s | Opus sends 50/s at the default frame time, so this tolerates well over half the packets being lost. The question is intelligibility, not perfection. |
| Audio concealment ratio | < 0.4 | Concealment is how a receiver papers over packets that never arrived. Past roughly a third of the signal it is not speech any more. **A byte counter cannot see this** — audio can arrive at full rate and be silence. |
| Inbound frame rate | ≥ 5/s | Below this, video is a slideshow. |
| Freeze time per interval | < 50% | A stream can satisfy an average frame rate while frozen for half the window. |
| Send path (senders only) | bytes advancing, ≥ 5 frames/s encoded | A participant that has stopped publishing is not healthy, however well it receives. |

A participant is healthy when it is publishing as expected **and** receiving usable streams from every
sender it should be hearing. Receivers publish nothing by design and are graded on the receive path
only. `channelLastN` caps the expected video count, so a capped subscription is not counted as failure.

An **interruption** is three or more consecutive unhealthy intervals. One bad interval is noise — a key
frame request, a scheduler hiccup on a busy host — and calling it an outage would make the suite
useless as a gate.

---

## Objectives

A scenario passes when no `error`-severity objective is missed. Defined in [`slo.ts`](slo.ts):

| Objective | Requirement | Severity |
| --- | --- | --- |
| `join.success` | every participant joins and connects ICE | error |
| `media.establish.p95` | ≤ 15s from joining to having media | error |
| `steady.audio.availability` | ≥ 99% outside fault windows | error |
| `steady.video.availability` | ≥ 97% outside fault windows | error |
| `fault.audio.availability` | ≥ 95% during faults not permitted to interrupt audio | error |
| `fault.video.availability` | ≥ 90% during faults not permitted to interrupt video | warn |
| `outage.withinBudget` | no interruption exceeds its fault's budget | error |
| `recovery.audio.p95` | ≤ 8s after a fault is withdrawn | error |
| `recovery.video.p95` | ≤ 12s after a fault is withdrawn | error |
| `recovery.max` | ≤ 25s for any participant | error |
| `end.allHealthy` | everyone has media again at the end | error |
| `diagnosis.coverage` | every interruption attributed to a component | warn |
| `probe.unexplainedGaps` | no sampling gap that no fault explains | warn |

### Why pass and fail are objective

Every fault carries an **impact budget** saying what it is allowed to break and how long recovery may
take. Expected degradation is therefore not a violation, and the two are never confused:

| Fault | Audio may stop | Video may stop | Recovery budget |
| --- | --- | --- | --- |
| `packet_loss` | no | only above 10% | 8s |
| `packet_latency` | no | no | 5s |
| `bandwidth_limit` | no | yes | 10s |
| `cpu_throttle` | no | yes | 10s |
| `websocket_interrupt` | **no** | **no** | 20s |
| `udp_block` | yes | yes | 25s |
| `nic_down` | yes | yes | 20s |
| `jvb_restart` | yes | yes | 30s |

So 15% packet loss silencing a participant is a failure, while a blackholed bridge doing so is not —
that one is graded on how fast the conference comes back instead. Availability is measured separately
inside and outside fault windows, because the same percentage means different things in the two cases.

The two `warn` objectives are quality signals about the harness rather than the deployment. An
unrecognised signature is a gap in the rule set; it belongs in the report, not in a red pull request.

---

## Diagnostics

Each interruption is attributed by the first rule that recognises it, so exactly one component is
blamed and the reasoning is named. Rules read *evidence* first and treat an injected fault as
corroboration, which means the same rules diagnose a genuinely broken deployment — not only the faults
this harness injected. Rules that reach the same conclusion are merged, so a conference-wide
interruption is one finding covering many participants rather than ten copies.

| Rule | Signature | Blames |
| --- | --- | --- |
| `CLIENT_NIC_DOWN` | every participant in one container lost media, nobody outside it did, transport dead | client network |
| `SIGNALLING_TRANSPORT_DOWN` | signalling reported down for most of the window | client network (if injected) or Prosody |
| `CLIENT_CPU_SATURATED` | frame rate collapsed, transport still connected | client CPU |
| `BRIDGE_RESTARTED` | bridge health gap; if the bridge returned but the client did not, blames Jicofo instead | JVB / Jicofo |
| `CONFERENCE_SESSION_LOST` | everyone ends with *no peer connection at all* after the faults were withdrawn | Jicofo |
| `BRIDGE_MEDIA_PATH_BLOCKED` | not peer-to-peer, transport never carried anything, everyone affected together | JVB |
| `PEER_UPLINK_DEGRADED` | own transport healthy, but a *peer's* uplink was impaired | client network (the sender's) |
| `CLIENT_NETWORK_DEGRADED` | own link impaired and media did not survive it | client network |
| `BRIDGE_DOWNLINK_DEGRADED` | bridge egress impaired | JVB |
| `UNDIAGNOSED` | nothing matched | unknown, with the evidence dumped |

`UNDIAGNOSED` reports what it saw rather than guessing. A confident wrong attribution costs more than
an honest gap, and it shows up as a `diagnosis.coverage` warning so the omission is visible.

Some conclusions only exist when scenarios are compared with each other:

| Rule | Signature | Blames |
| --- | --- | --- |
| `BRIDGE_UNREACHABLE_AT_SCALE` | two participants healthy, three or more not | JVB / firewall / UDP 10000 |
| `SIGNALLING_LIMIT_AT_SCALE` | joins only fail above a certain conference size | Prosody |

Each interruption in the report looks like this:

```json
{
  "id": "tier-03-p02-audio-1",
  "participant": "p02",
  "mediaKind": "audio",
  "startMs": 41200, "endMs": 49800, "durationMs": 8600,
  "activeFaultIds": [ "f07" ],
  "overBudget": true,
  "recoveryMs": 3100
}
```

with a matching entry in `diagnoses`:

```json
{
  "ruleId": "BRIDGE_MEDIA_PATH_BLOCKED",
  "component": "jvb",
  "confidence": "high",
  "outageIds": [ "tier-03-p02-audio-1" ],
  "explanation": "Media could not cross the bridge on UDP/10000 while signalling was working …",
  "remediation": "Open UDP/10000 to the bridge in both directions and confirm JVB_ADVERTISE_IPS …",
  "evidence": [
    { "signal": "transport.iceConnectionState", "value": "failed" },
    { "signal": "outage.scope", "value": "p01,p02,p03" },
    { "signal": "transport.usingTurn", "value": false }
  ]
}
```

---

## Troubleshooting playbook

What the harness concludes, and what to do about it.

### Two participants work but three or more fail → JVB, firewall, or UDP/10000

Reported as `BRIDGE_UNREACHABLE_AT_SCALE`. The single most common Jitsi deployment failure.

A two-person call is peer-to-peer and never touches the bridge; any larger conference must go through
it. Both conferences *formed*, so signalling — Prosody, the web container, Jicofo's presence — is
working. What is broken is the media path through the bridge.

In order of likelihood:

1. **UDP/10000 is not open to the bridge, in both directions.** Check the host firewall, the cloud
   security group, and any NAT in between.
2. **The bridge advertises an address clients cannot reach.** `JVB_ADVERTISE_IPS` (or
   `org.ice4j.ice.harvest.NAT_HARVESTER_PUBLIC_ADDRESS`) must be an address the clients can actually
   route to, not an internal one. The report's `transport.remotePort` and the bridge's static address
   show what the clients actually connected to.
3. **The bridge never registered with Jicofo.** Check the brewery MUC — `JVB_BREWERY_MUC` must match on
   both sides, and both must be able to reach Prosody.
4. **No TURN fallback.** With no relay configured there is nothing to fall back to when UDP is blocked.
   `transport.usingTurn` in the evidence says whether a relay carried anything.

### Everyone loses media at the same moment, transport never connects

Same cause as above, seen within a single scenario (`BRIDGE_MEDIA_PATH_BLOCKED`). The giveaway that it
is not a client problem is the scope: every participant at once, across different containers.

### Nobody has any session at all once the faults are withdrawn

`CONFERENCE_SESSION_LOST`. Distinct from a blocked media path: there is no peer connection to fail, so
nothing is even attempting to carry media. The conference was not re-established after the disruption.

This is the expected shape after a bridge restart in a **single-bridge deployment** — the bundled one
included. With no second bridge to fail over to, Jicofo must wait for the restarted bridge to
re-register in the brewery MUC and then re-invite every participant, which can take longer than the
recovery phase allows. On the bundled deployment a bridge restart routinely leaves the tier-3 conference
without a session for the remaining 25 seconds, so `end.allHealthy` fails.

Whether that is acceptable is a deployment question, and the harness deliberately reports it rather than
deciding for you. If you run more than one bridge, this should recover in seconds and a failure here is
a real finding; if you run one bridge, either raise the scenario's `recoveryMs`, or read it as the
measured cost of restarting your only bridge.

### One container's participants lose media, nobody else does

`CLIENT_NIC_DOWN`. The problem is on the client side of that group — host network, container network,
or anything between it and the deployment. Server components are exonerated by the fact that
participants elsewhere were unaffected.

### Everyone loses one particular participant, that participant is fine

`PEER_UPLINK_DEGRADED`. The interruption is recorded against the receivers, but the cause is the
sender's uplink. If a poor uplink is expected, the real finding is that the sender is not shedding
resolution and frame rate far enough to stay watchable.

### Media stopped when signalling did

`SIGNALLING_TRANSPORT_DOWN`. A conference is supposed to survive a signalling interruption with media
intact, so this points at ICE consent freshness, bridge channel fallback, or a client tearing media
down on a signalling error when it does not need to. With no fault injected, look at the XMPP
WebSocket path instead: Prosody, and the nginx proxying of `/xmpp-websocket` in the web container,
including idle timeouts and upgrade headers.

### Video degrades while audio holds

Usually correct behaviour under `bandwidth_limit` or `cpu_throttle` — video is expected to give ground
first. It is only a finding if `recovery.video.p95` is missed, or if video never comes back.

### Audio degrades under packet loss or latency

Always a finding. Opus with in-band redundancy is expected to stay intelligible at these rates. Check
that redundancy is enabled and that audio is not being starved by video on a constrained link.

### Participants only fail to join above a certain size

`SIGNALLING_LIMIT_AT_SCALE`. Joining is signalling, not media. Look for `mod_muc_max_occupants`,
Prosody rate limits on connections or stanzas, c2s connection limits, file descriptor limits on the
Prosody and web containers, and Jicofo's own participant limits.

### The findings look like the test host, not the deployment

Check the preflight line at the top of the log. If the host has fewer cores than the tier wants,
encoder starvation shows up as video findings that belong to the machine. Run a smaller tier.

---

## Running against an existing deployment

```bash
CHAOS_SUT=external CHAOS_BASE_URL=https://meet.example.com/ npm run chaos -- --tiers 2,3
```

The browsers still run in containers, so client-side faults all work. Faults needing container access —
`udp_block`, `jvb_restart`, and bridge-side impairment — are recorded as `skipped` with a reason rather
than silently passing, and the summary lists them. Server-side evidence (bridge health, Colibri
statistics, bridge logs) is unavailable, so some diagnoses drop to `medium` confidence.

---

## Continuous integration

[`.github/workflows/chaos.yml`](../../.github/workflows/chaos.yml):

- **`analysis`** — typecheck, lint, unit tests and a dry run of every tier. No Docker, fails fast.
- **`chaos`** — tiers 2, 3 and 10 on pull requests touching the harness, and on master. Publishes the
  summary to the job summary and uploads `test-results/chaos/` as an artifact.
- **`chaos-large`** — nightly and on demand, with `tiers`, `seed`, `duration_scale` and `runner`
  inputs. This is how to run the 25 participant tier: dispatch it with a larger runner label.

`npm run tsc:chaos` is part of `npm run tsc:ci`, so the harness cannot silently stop compiling.

Pin `CHAOS_JITSI_TAG` to an explicit `stable-NNNN` tag to freeze the deployment under test. Whatever
tag is used, the resolved image digests are recorded in `environment.images`, so a result stays
attributable to exact image content after a floating tag has moved on.

---

## Extending

**A new fault.** Add a member to `FaultType` in [`types.ts`](types.ts) — the registry is keyed by that
union, so the compiler will tell you what is missing. Implement `Fault` (`describe`, `inject`, `heal`,
and `unavailableReason` if it needs access it might not have), register it in
[`faults/registry.ts`](faults/registry.ts), and add it to `KINDS` plus its duration, parameters and
impact budget in [`faults/scheduler.ts`](faults/scheduler.ts). `heal` must be safe to call twice and
after a partly applied injection.

**A new diagnostic rule.** Add it to `OUTAGE_RULES` in [`analysis/rules.ts`](analysis/rules.ts), most
specific first. Prefer keying on evidence and treating an injected fault as corroboration, so the rule
also fires on a genuinely broken deployment. Add a case to
[`analysis/diagnose.test.ts`](analysis/diagnose.test.ts).

**A new tier.** Add an entry to `SCENARIOS` in [`scenarios.ts`](scenarios.ts). The scheduler test
asserts every shipped scenario achieves full fault coverage across several seeds, so a window too
short to fit every fault will fail that test rather than quietly under-testing.

**Changing the report shape.** Update `IChaosReport` and [`report/schema.json`](report/schema.json)
together, and bump `schemaVersion` for an incompatible change.

---

## Layout

```
cli.ts                  argument parsing, exit codes
runner.ts               run orchestration, preflight, dry run, environment capture
scenarioRunner.ts       one scenario: join → baseline → chaos → recovery → report
scenarios.ts            the tier table
slo.ts                  the objectives and their evaluation
config.ts  paths.ts  logger.ts  random.ts  util.ts  http.ts
fixtures.ts             builders used by the tests

faults/       types.ts (the Fault contract) · network.ts · client.ts · server.ts
              registry.ts · scheduler.ts
infra/        docker.ts (CLI wrapper, netns sidecar) · sut.ts · clients.ts · netem.ts
participants/ ChaosParticipant.ts · collector.ts (in-page) · probes.ts · appSurface.ts
analysis/     health.ts · outages.ts · rules.ts · diagnose.ts
report/       writer.ts · junit.ts · schema.json
docker/       docker-compose.sut.yml · docker-compose.clients.yml · Dockerfile.netadmin
```

`participants/appSurface.ts` is worth knowing about: it declares the exact set of jitsi-meet internals
the browser-side code depends on. If a rename there breaks this suite, that file is the list of
suspects.

---

## Limitations

- **Chromium only.** The DevTools protocol faults and several `getStats()` fields have no Firefox
  equivalent.
- **Egress-only impairment.** Covered from both ends instead; see [The faults](#the-faults).
- **Network faults act on a container, not a session.** A group of participants shares a namespace. The
  report always names the affected set, and the group size is `CHAOS_CLIENTS_PER_CONTAINER` — set it to
  1 for one-participant-per-namespace granularity, at the cost of more containers.
- **The bundled deployment runs a single bridge.** A `jvb_restart` therefore has nowhere to fail over
  to, and recovery depends on Jicofo re-inviting everyone once the bridge re-registers. See the playbook
  entry for `CONFERENCE_SESSION_LOST`.
- **The bundled deployment has no TURN server.** Blocking UDP therefore leaves no fallback path, which
  is the honest reading of "no relay configured" rather than a simulation of one failing.
- **Synthetic media.** Audio comes from `tests/resources/fakeAudioStream.wav`, so it has real energy and
  the concealment check is meaningful. Video is Chromium's synthetic pattern, which is easier to encode
  than a real camera feed; absolute bitrates are not comparable to production.
- **Interface-down blinds the control channel.** By design, and handled: the in-page collector keeps
  recording, healing goes through the Docker daemon, and an in-container watchdog restores the
  interface if the harness dies mid-fault. The gap is recorded as expected.
