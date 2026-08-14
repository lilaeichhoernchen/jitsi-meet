import fs from 'fs';
import path from 'path';
import { remote } from 'webdriverio';

import { config } from '../config';
import { IClientGroup } from '../infra/clients';
import { Logger, logger } from '../logger';
import { IProbeGap, IScenarioConfig, IStatsSample, ParticipantRole } from '../types';
import { errorMessage } from '../util';

import { COLLECTOR_GLOBAL, drainCollector, installCollector, stopCollector } from './collector';
import {
    probeAppReady,
    probeEndpointId,
    probeHangup,
    probeIceConnected,
    probeJoined,
    probeLocalTracks,
    probePrejoinDisabled
} from './probes';

/**
 * Where docker-compose.clients.yml mounts tests/resources inside the browser container. Chromium's
 * fake audio device reads the WAV from there so that senders emit real audio energy.
 */
const AUDIO_FIXTURE = '/opt/chaos-resources/fakeAudioStream.wav';

/** Test ids of the pre-join screen and its Join button, as used by tests/pageobjects/PreJoinScreen.ts. */
const PREJOIN_SCREEN_TEST_ID = 'prejoin.screen';
const PREJOIN_JOIN_BUTTON_TEST_ID = 'prejoin.joinMeeting';

/** How long to wait for the pre-join screen and its button. */
const PREJOIN_TIMEOUT_MS = 30_000;

/** How long to wait for a sender's local tracks to appear after joining. */
const PUBLISH_TIMEOUT_MS = 20_000;

/** What a participant needs in order to join. */
export interface IChaosParticipantOptions {
    /** The harness epoch, so all participants share one timeline. */
    epochMs: number;

    /** The browser container hosting this participant. */
    group: IClientGroup;

    /** Stable id such as `p03`. */
    name: string;

    role: ParticipantRole;

    roomName: string;

    scenario: IScenarioConfig;
}

/**
 * One browser session in a conference.
 *
 * Owns its WebDriver session, the in-page stats collector, and the per-participant faults that are
 * applied through the DevTools protocol. Every method is written to tolerate the control channel
 * being unavailable, because faults are allowed to make exactly that happen.
 */
export class ChaosParticipant {
    private readonly _log: Logger;
    private readonly _options: IChaosParticipantOptions;
    private readonly _probeGaps: IProbeGap[] = [];
    private readonly _samples: IStatsSample[] = [];

    private _browser?: WebdriverIO.Browser;
    private _browserVersion?: string;
    private _endpointId?: string;
    private _failure?: string;
    private _gapStartMs: number | null = null;
    private _gapReason = '';
    private _gapExpected = false;
    private _joinedAtMs: number | null = null;

    /**
     * @param {IChaosParticipantOptions} options - Identity, role and conference to join.
     */
    constructor(options: IChaosParticipantOptions) {
        this._options = options;
        this._log = logger.child(options.name);
    }

    /**
     * The browser container hosting this participant.
     *
     * @returns {IClientGroup} The group.
     */
    get group(): IClientGroup {
        return this._options.group;
    }

    /**
     * @returns {string} The participant's stable id.
     */
    get name(): string {
        return this._options.name;
    }

    /**
     * @returns {ParticipantRole} Whether the participant publishes media.
     */
    get role(): ParticipantRole {
        return this._options.role;
    }

    /**
     * @returns {string | undefined} The version of the browser that ran this session.
     */
    get browserVersion(): string | undefined {
        return this._browserVersion;
    }

    /**
     * @returns {string | undefined} The conference endpoint id, once known.
     */
    get endpointId(): string | undefined {
        return this._endpointId;
    }

    /**
     * @returns {string | undefined} Why the participant failed, when it did.
     */
    get failure(): string | undefined {
        return this._failure;
    }

    /**
     * @returns {number | null} Milliseconds since the run epoch at which the MUC was joined.
     */
    get joinedAtMs(): number | null {
        return this._joinedAtMs;
    }

    /**
     * @returns {readonly IProbeGap[]} Windows in which no samples could be collected.
     */
    get probeGaps(): readonly IProbeGap[] {
        return this._probeGaps;
    }

    /**
     * @returns {readonly IStatsSample[]} Every sample drained so far, in recording order.
     */
    get samples(): readonly IStatsSample[] {
        return this._samples;
    }

    /**
     * Opens a browser session, joins the conference and starts sampling.
     *
     * @returns {Promise<void>}
     */
    async start(): Promise<void> {
        const browser = await remote({
            capabilities: {
                acceptInsecureCerts: true,
                browserName: 'chrome',
                'goog:chromeOptions': {
                    args: this._chromeArgs()
                }
            },
            connectionRetryCount: 3,
            connectionRetryTimeout: 120_000,
            hostname: '127.0.0.1',
            // The harness has its own logging; WebDriver's own output would bury it.
            logLevel: 'error',
            path: '/',
            port: this.group.hostPort,
            protocol: 'http'
        });

        this._browser = browser;
        this._browserVersion = (browser.capabilities as { browserVersion?: string; }).browserVersion;

        const url = this._joinUrl();

        this._log.debug(`Joining ${url}`);
        await browser.url(url);

        await this._passPrejoin(browser);

        await browser.waitUntil(() => browser.execute(probeJoined), {
            timeout: config.participants.joinTimeoutMs,
            timeoutMsg: `${this.name} did not join the conference`
        });
        this._joinedAtMs = this._nowMs();

        await browser.waitUntil(() => browser.execute(probeIceConnected), {
            timeout: config.participants.joinTimeoutMs,
            timeoutMsg: `${this.name} joined but ICE never connected`
        });

        this._endpointId = await browser.execute(probeEndpointId) ?? undefined;

        await this._assertPublishing(browser);

        await browser.execute(installCollector, {
            epochMs: this._options.epochMs,
            globalName: COLLECTOR_GLOBAL,
            intervalMs: config.sampling.intervalMs,
            maxSamples: config.sampling.maxBufferedSamples
        });

        this._log.info(`Joined as ${this._endpointId ?? 'unknown'} (${this.role}) in group ${this.group.index}`);
    }

    /**
     * Pulls buffered samples out of the page.
     *
     * A failure here is expected while a fault is breaking the control channel, so the caller says
     * whether that is the case. Either way the window is recorded as a probe gap: unexplained gaps
     * are a finding in their own right, and expected ones are needed to keep an outage from being
     * blamed on missing data.
     *
     * @param {string | null} expectedGapReason - Why the control channel may be down, or null.
     * @returns {Promise<void>}
     */
    async drain(expectedGapReason: string | null): Promise<void> {
        if (!this._browser) {
            return;
        }

        try {
            const result = await this._browser.execute(drainCollector, COLLECTOR_GLOBAL);

            if (result.missing) {
                // The page reloaded and lost the collector. Reinstalling keeps the rest of the
                // scenario measurable, and the gap already records the discontinuity.
                this._log.warn('Collector was missing; reinstalling');
                await this._browser.execute(installCollector, {
                    epochMs: this._options.epochMs,
                    globalName: COLLECTOR_GLOBAL,
                    intervalMs: config.sampling.intervalMs,
                    maxSamples: config.sampling.maxBufferedSamples
                });
            }

            if (result.dropped > 0) {
                this._log.warn(`Dropped ${result.dropped} buffered samples; drain interval is too long`);
            }

            this._samples.push(...result.samples);
            this._closeGap();
        } catch (error) {
            this._openOrExtendGap(expectedGapReason ?? errorMessage(error), expectedGapReason !== null);
        }
    }

    /**
     * Applies or clears DevTools CPU throttling.
     *
     * @param {number} rate - Slowdown multiplier; 1 means no throttling.
     * @returns {Promise<void>}
     */
    async setCpuThrottling(rate: number): Promise<void> {
        await this._requireBrowser().sendCommand('Emulation.setCPUThrottlingRate', { rate });
    }

    /**
     * Takes the browser's HTTP and WebSocket stack offline, or restores it.
     *
     * This is deliberately not a media fault. Chrome's network emulation applies to the URL request
     * stack, which carries the XMPP WebSocket and the bridge channel, but not to WebRTC's own
     * transport — so RTP keeps flowing. That is exactly the isolation the harness wants: signalling
     * disappears while media should survive, and if media dies anyway the client is not tolerating
     * signalling loss the way it should.
     *
     * @param {boolean} offline - True to disconnect, false to restore.
     * @returns {Promise<void>}
     */
    async setSignallingOffline(offline: boolean): Promise<void> {
        const browser = this._requireBrowser();

        if (offline) {
            await browser.setNetworkConditions({
                download_throughput: 0,
                latency: 0,
                offline: true,
                upload_throughput: 0
            });
        } else {
            await browser.deleteNetworkConditions();
        }
    }

    /**
     * Records that the participant could not be brought up or kept alive.
     *
     * @param {unknown} error - The cause.
     * @returns {void}
     */
    markFailed(error: unknown): void {
        this._failure = errorMessage(error);
        this._log.error(`Failed: ${this._failure}`);
    }

    /**
     * Leaves the conference, saves the browser log and closes the session.
     *
     * Never throws: teardown problems must not mask the result of the run.
     *
     * @param {string} logDirectory - Where to write the browser console log.
     * @returns {Promise<void>}
     */
    async stop(logDirectory: string): Promise<void> {
        const browser = this._browser;

        if (!browser) {
            return;
        }

        // Order matters: drain before hanging up, or the last seconds of samples are lost.
        await this.drain(null);

        for (const step of [
            async () => await browser.execute(stopCollector, COLLECTOR_GLOBAL),
            () => Promise.resolve(this._saveSamples(logDirectory)),
            async () => await browser.execute(probeHangup),
            async () => await browser.deleteSession()
        ]) {
            try {
                await step();
            } catch (error) {
                this._log.debug(`Teardown step failed: ${errorMessage(error)}`);
            }
        }

        this._browser = undefined;
        this._closeGap();
    }

    /**
     * Gets past the pre-join screen, when the deployment shows one.
     *
     * The obvious alternative — overriding `config.prejoinConfig.enabled` in the URL — cannot be used:
     * jitsi-meet treats that specific override as a request to start without media and sets
     * `disableInitialGUM`, so every participant would join with no tracks at all and the entire run
     * would measure nothing. Clicking through is what the functional suite does too; see
     * tests/helpers/Participant.ts.
     *
     * @param {WebdriverIO.Browser} browser - The session.
     * @returns {Promise<void>}
     */
    private async _passPrejoin(browser: WebdriverIO.Browser): Promise<void> {
        await browser.waitUntil(() => browser.execute(probeAppReady), {
            timeout: config.participants.joinTimeoutMs,
            timeoutMsg: `${this.name} never initialised the application`
        });

        if (await browser.execute(probePrejoinDisabled)) {
            this._log.debug('The deployment has no pre-join screen');

            return;
        }

        await browser.$(`[data-testid="${PREJOIN_SCREEN_TEST_ID}"]`).waitForDisplayed({
            timeout: PREJOIN_TIMEOUT_MS,
            timeoutMsg: `${this.name} never showed the pre-join screen`
        });

        const joinButton = browser.$(`[data-testid="${PREJOIN_JOIN_BUTTON_TEST_ID}"]`);

        await joinButton.waitForDisplayed({
            timeout: PREJOIN_TIMEOUT_MS,
            timeoutMsg: `${this.name} never showed the pre-join Join button`
        });
        await joinButton.click();
    }

    /**
     * Checks that a sender actually ended up with media to publish.
     *
     * Without this, a client that joined with no tracks reports zero availability on every objective,
     * which reads as a catastrophic deployment failure rather than what it is. Failing here names the
     * real problem instead.
     *
     * @param {WebdriverIO.Browser} browser - The session.
     * @returns {Promise<void>}
     */
    private async _assertPublishing(browser: WebdriverIO.Browser): Promise<void> {
        if (this.role !== 'sender') {
            return;
        }

        const tracks = await browser.waitUntil(
            async () => {
                const counts = await browser.execute(probeLocalTracks);

                return counts.audio > 0 && counts.video > 0 ? counts : false;
            },
            {
                timeout: PUBLISH_TIMEOUT_MS,
                timeoutMsg: `${this.name} is a sender but published no local audio and video tracks. `
                    + 'Check that media capture is working in the browser container and that nothing has '
                    + 'set config.disableInitialGUM.'
            });

        this._log.debug(`Publishing ${tracks.audio} audio and ${tracks.video} video track(s)`);
    }

    /**
     * Returns the browser session, or throws when there is none.
     *
     * @returns {WebdriverIO.Browser} The session.
     */
    private _requireBrowser(): WebdriverIO.Browser {
        if (!this._browser) {
            throw new Error(`${this.name} has no browser session`);
        }

        return this._browser;
    }

    /**
     * Milliseconds since the run epoch.
     *
     * @returns {number} The offset.
     */
    private _nowMs(): number {
        return Date.now() - this._options.epochMs;
    }

    /**
     * Starts a probe gap, or extends the one already open.
     *
     * @param {string} reason - Why sampling is unavailable.
     * @param {boolean} expected - Whether a fault explains it.
     * @returns {void}
     */
    private _openOrExtendGap(reason: string, expected: boolean): void {
        if (this._gapStartMs === null) {
            this._gapStartMs = this._nowMs();
            this._gapReason = reason;
            this._gapExpected = expected;
            this._log.debug(`Probe gap opened: ${reason}`);
        } else if (expected && !this._gapExpected) {
            // A gap that began before the fault was injected is explained by it from here on.
            this._gapExpected = true;
            this._gapReason = reason;
        }
    }

    /**
     * Closes an open probe gap, if any.
     *
     * @returns {void}
     */
    private _closeGap(): void {
        if (this._gapStartMs === null) {
            return;
        }

        this._probeGaps.push({
            endMs: this._nowMs(),
            expected: this._gapExpected,
            reason: this._gapReason,
            startMs: this._gapStartMs
        });
        this._gapStartMs = null;
        this._gapReason = '';
        this._gapExpected = false;
    }

    /**
     * Writes this participant's raw samples next to the report.
     *
     * The samples are the evidence behind every verdict the analysis reaches, and they are cumulative
     * counters rather than derived rates, so a report can be re-analysed — or a threshold questioned —
     * without running the conference again. This is the file to open when a result looks wrong.
     *
     * @param {string} directory - Where to write the samples.
     * @returns {void}
     */
    private _saveSamples(directory: string): void {
        fs.mkdirSync(directory, { recursive: true });
        fs.writeFileSync(
            path.join(directory, `${this.name}.samples.json`),
            `${JSON.stringify({
                endpointId: this._endpointId,
                joinedAtMs: this._joinedAtMs,
                name: this.name,
                probeGaps: this._probeGaps,
                role: this.role,
                samples: this._samples
            }, null, 2)}\n`);
    }

    /**
     * Builds the Chromium command line.
     *
     * @returns {string[]} The arguments.
     */
    private _chromeArgs(): string[] {
        const args = [
            '--allow-insecure-localhost',
            '--autoplay-policy=no-user-gesture-required',

            // The in-page collector samples on an interval. Without these, Chromium would throttle
            // its timers whenever the window is considered hidden and the sample cadence would drift.
            '--disable-background-timer-throttling',
            '--disable-backgrounding-occluded-windows',
            '--disable-renderer-backgrounding',

            '--disable-infobars',

            // The bundled SUT serves a self-signed certificate on a private network.
            '--ignore-certificate-errors',

            // Mutes playback only; capture is unaffected.
            '--mute-audio',
            '--no-sandbox',
            '--use-fake-device-for-media-stream',
            '--use-fake-ui-for-media-stream',
            `--use-file-for-fake-audio-capture=${AUDIO_FIXTURE}`,
            '--window-size=1280,720'
        ];

        if (config.participants.headless) {
            args.push('--headless=new');
        }

        return args;
    }

    /**
     * Builds the conference URL, including the configuration overrides the scenario needs.
     *
     * Overrides go through URL hash parameters, which is jitsi-meet's supported mechanism and keeps
     * the harness from having to import application code. Encoding matches
     * react/features/base/util/uri.ts: each value is JSON, then URL-encoded.
     *
     * @returns {string} The URL to open.
     */
    private _joinUrl(): string {
        const { roomName, scenario } = this._options;
        const base = config.sut.baseUrl.endsWith('/') ? config.sut.baseUrl : `${config.sut.baseUrl}/`;
        const receiver = this.role === 'receiver';
        const overrides: Record<string, boolean | number | string> = {
            'config.analytics.disabled': true,

            // -1 subscribes to every sender, so a receiver is expected to see all of them and the
            // health check can require exactly that.
            'config.channelLastN': scenario.channelLastN,

            // In a two-person conference this governs whether the client keeps a full subscription.
            'config.disable1On1Mode': !scenario.p2pEnabled,
            'config.disableAP': true,
            'config.disableDeepLinking': true,

            // These raise notifications that would interfere with nothing but the logs.
            'config.enableNoAudioDetection': false,
            'config.enableNoisyMicDetection': false,
            'config.gatherStats': true,
            'config.p2p.enabled': scenario.p2pEnabled,

            // The bundled SUT has no TURN server; see the TURN_FALLBACK_UNAVAILABLE rule.
            'config.p2p.useStunTurn': false,
            'config.pcStatsInterval': 1500,

            // config.prejoinConfig.enabled is deliberately NOT overridden here. jitsi-meet treats that
            // particular URL override as a request to start without media and sets disableInitialGUM,
            // which would leave every participant with no tracks. The pre-join screen is clicked through
            // instead; see _passPrejoin.
            'config.requireDisplayName': false,
            'config.resolution': config.participants.videoHeight,

            // Receivers join muted but stay subscribed, which is what makes a large tier affordable.
            'config.startWithAudioMuted': receiver,
            'config.startWithVideoMuted': receiver,
            'config.testing.testMode': true,
            'userInfo.displayName': this.name
        };
        const hash = Object.entries(overrides)
            .map(([ key, value ]) => `${key}=${encodeURIComponent(JSON.stringify(value))}`)
            .join('&');

        return `${base}${encodeURIComponent(roomName)}#${hash}`;
    }
}
