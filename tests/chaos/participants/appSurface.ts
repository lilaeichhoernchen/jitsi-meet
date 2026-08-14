/**
 * The subset of the in-page jitsi-meet application surface the harness depends on.
 *
 * The harness runs in Node and must not import application code, but the functions it serialises
 * into the browser do read application internals. Declaring that surface here, rather than reaching
 * into `any`, makes the dependency explicit: this file *is* the list of internals that will break
 * the chaos suite if they are renamed. Everything is optional so that every access is forced
 * through `?.` and a missing internal degrades to "unknown" instead of throwing.
 *
 * The accessors mirror the ones the functional suite already relies on — see
 * tests/specs/misc/connectivity.spec.ts for `jvbJingleSession.peerconnection.peerconnection` and
 * tests/helpers/Participant.ts for `getConnectionState`, `isJoined` and `getStats`.
 */

/** A Jingle session, which wraps a lib-jitsi-meet peer connection around a browser one. */
export interface IJingleSession {
    peerconnection?: {
        peerconnection?: RTCPeerConnection;
    };
}

/** The signalling layer, which knows which endpoint owns which SSRC. */
export interface ISignalingLayer {
    getSSRCOwner?: (ssrc: number) => string | undefined;
}

/** Conference-level bitrate totals, as surfaced by lib-jitsi-meet's statistics. */
export interface IConferenceStats {
    bitrate?: {
        download?: number;
        upload?: number;
    };
}

/** The lib-jitsi-meet conference room. */
export interface IJitsiRoom {
    _signalingLayer?: ISignalingLayer;
    getParticipantCount?: () => number;
    isP2PActive?: () => boolean;
    jvbJingleSession?: IJingleSession;
    p2pJingleSession?: IJingleSession;
    xmpp?: {
        connection?: {
            connected?: boolean;
        };
    };
}

/** The application's conference facade. */
export interface IJitsiConference {
    _room?: IJitsiRoom;
    getConnectionState?: () => string | undefined;
    getMyUserId?: () => string | undefined;
    getP2PConnectionState?: () => string | undefined;
    getStats?: () => IConferenceStats | undefined;
    hangup?: () => void;
    isJoined?: () => boolean;
}

/** An entry of the `features/base/tracks` redux state. */
export interface IReduxTrack {
    local?: boolean;
    mediaType?: string;
    muted?: boolean;
}

/** The `APP` global. */
export interface IJitsiApp {
    conference?: IJitsiConference;

    /**
     * The redux store. Only created once `conference.init` has run, which makes its presence the signal
     * that the application is ready to be interacted with.
     */
    store?: {
        getState: () => Record<string, unknown> | undefined;
    };
}

/**
 * The `config` global, as the deployment delivered it and the URL overrode it.
 *
 * Read to decide whether the pre-join screen will appear at all, which depends on the deployment.
 */
export interface IJitsiPageConfig {
    prejoinConfig?: {
        enabled?: boolean;
    };
}
