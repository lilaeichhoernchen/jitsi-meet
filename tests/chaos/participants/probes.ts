import type { IJitsiApp, IJitsiPageConfig, IReduxTrack } from './appSurface';

/**
 * The jitsi-meet application object on `window`. See ./appSurface.ts for what the harness reads from
 * it and why.
 */
declare const APP: IJitsiApp | undefined;

/** The effective client configuration on `window`. */
declare const config: IJitsiPageConfig | undefined;

/**
 * Whether the application has initialised far enough to be interacted with.
 *
 * The redux store is created by `conference.init`, and the pre-join screen's Join button can be in the
 * DOM before that has happened — clicking it then does nothing, because the React handlers are not
 * mounted yet. This is the same guard the functional suite uses in tests/helpers/Participant.ts.
 *
 * Serialised and executed in the browser, so the body may not reference module scope.
 *
 * @returns {boolean} True once the store exists.
 */
export function probeAppReady(): boolean {
    return typeof APP !== 'undefined' && Boolean(APP?.store);
}

/**
 * Whether the deployment has the pre-join screen switched off.
 *
 * When it is off there is no Join button to click. Note that the harness deliberately does *not*
 * override `prejoinConfig.enabled` from the URL: jitsi-meet treats that particular override as a
 * request to start without media at all (it sets `disableInitialGUM`), which would leave every
 * participant with no tracks and make the whole run meaningless. See
 * react/features/base/config/functions.any.ts.
 *
 * Serialised and executed in the browser, so the body may not reference module scope.
 *
 * @returns {boolean} True when no pre-join screen will be shown.
 */
export function probePrejoinDisabled(): boolean {
    return typeof config !== 'undefined' && config?.prejoinConfig?.enabled === false;
}

/**
 * How many local tracks of each kind the client has published.
 *
 * Read from redux, which is the authoritative source. Used to fail fast with a clear message when a
 * sender ends up with no media: without this check the symptom is every objective reporting zero
 * availability, which looks like a catastrophic deployment fault rather than a setup problem.
 *
 * Serialised and executed in the browser, so the body may not reference module scope.
 *
 * @returns {object} Counts of local audio and video tracks.
 */
export function probeLocalTracks(): { audio: number; video: number; } {
    const empty = {
        audio: 0,
        video: 0
    };

    if (typeof APP === 'undefined') {
        return empty;
    }

    const tracks = APP?.store?.getState?.()?.['features/base/tracks'];

    if (!Array.isArray(tracks)) {
        return empty;
    }

    const local = (tracks as IReduxTrack[]).filter(track => track.local === true);

    return {
        audio: local.filter(track => track.mediaType === 'audio').length,
        video: local.filter(track => track.mediaType === 'video').length
    };
}

/**
 * Whether the client has joined the MUC.
 *
 * Serialised and executed in the browser, so the body may not reference module scope.
 *
 * @returns {boolean} True once joined.
 */
export function probeJoined(): boolean {
    return typeof APP !== 'undefined' && APP?.conference?.isJoined?.() === true;
}

/**
 * Whether either the bridge or the peer-to-peer connection has completed ICE.
 *
 * Both are accepted because a two-person conference starts on the bridge and then migrates to
 * peer-to-peer, so which one is "the" connection depends on when the question is asked.
 *
 * A momentary `disconnected` state that still carries media is treated as connected: Chrome reports
 * that during a consent-check blip, and failing a join on it would be a false negative. This mirrors
 * the tolerance in tests/helpers/Participant.ts.
 *
 * Serialised and executed in the browser, so the body may not reference module scope.
 *
 * @returns {boolean} True when connected.
 */
export function probeIceConnected(): boolean {
    if (typeof APP === 'undefined') {
        return false;
    }

    const conference = APP?.conference;
    const states = [ conference?.getConnectionState?.(), conference?.getP2PConnectionState?.() ];

    if (states.includes('connected')) {
        return true;
    }

    if (states.includes('disconnected')) {
        return (conference?.getStats?.()?.bitrate?.download ?? 0) > 0;
    }

    return false;
}

/**
 * The client's endpoint id, which server-side logs and diagnoses are keyed by.
 *
 * Serialised and executed in the browser, so the body may not reference module scope.
 *
 * @returns {string | undefined} The endpoint id, or undefined before the conference exists.
 */
export function probeEndpointId(): string | undefined {
    if (typeof APP === 'undefined') {
        return undefined;
    }

    return APP?.conference?.getMyUserId?.() ?? undefined;
}

/**
 * Leaves the conference cleanly, so the other participants see a normal departure rather than a
 * timeout.
 *
 * Serialised and executed in the browser, so the body may not reference module scope.
 *
 * @returns {void}
 */
export function probeHangup(): void {
    if (typeof APP === 'undefined') {
        return;
    }

    APP?.conference?.hangup?.();
}
