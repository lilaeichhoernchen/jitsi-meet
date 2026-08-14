import { Fault, IFaultRuntime } from './types';

/**
 * Slows a single browser down with DevTools CPU throttling.
 *
 * This is the closest available stand-in for a participant on an underpowered or busy machine. It is
 * applied per session rather than per container, so one participant can be starved while its
 * neighbours in the same container stay healthy — which is what makes "only this client degraded"
 * distinguishable from "the whole container's network degraded".
 *
 * The expected signature is an encode or decode frame rate that collapses while the transport stays
 * connected and packet counters keep moving. Audio is expected to survive: it costs almost nothing to
 * encode, so a client that loses audio to CPU pressure alone is misbehaving.
 */
export class CpuThrottleFault extends Fault {
    /**
     * @returns {string} The description.
     */
    override describe(): string {
        return `${this._number('rate')}x CPU slowdown on ${this.spec.target}`;
    }

    /**
     * Applies the slowdown.
     *
     * @param {IFaultRuntime} runtime - The runtime.
     * @returns {Promise<void>}
     */
    async inject(runtime: IFaultRuntime): Promise<void> {
        await this._participant(runtime).setCpuThrottling(this._number('rate'));
    }

    /**
     * Removes the slowdown.
     *
     * @param {IFaultRuntime} runtime - The runtime.
     * @returns {Promise<void>}
     */
    async heal(runtime: IFaultRuntime): Promise<void> {
        // A rate of 1 is the DevTools protocol's way of saying "no throttling".
        await this._participant(runtime).setCpuThrottling(1);
    }
}

/**
 * Disconnects a single browser's HTTP and WebSocket traffic.
 *
 * This severs the XMPP WebSocket that carries signalling, and the bridge channel, while leaving media
 * untouched: Chrome's network emulation applies to the URL request stack, and WebRTC does not use it.
 * That distinction is the point of the fault. A conference is supposed to ride out a signalling blip
 * with media intact, so the interesting question is not whether signalling reconnects but whether
 * audio and video kept flowing while it was gone.
 *
 * The harness keeps full control of the browser throughout, because the WebDriver channel is served
 * by the driver rather than by the page's network stack.
 */
export class WebsocketInterruptFault extends Fault {
    /**
     * @returns {string} The description.
     */
    override describe(): string {
        return `signalling transport offline for ${this.spec.target}`;
    }

    /**
     * Takes the page's network stack offline.
     *
     * @param {IFaultRuntime} runtime - The runtime.
     * @returns {Promise<void>}
     */
    async inject(runtime: IFaultRuntime): Promise<void> {
        await this._participant(runtime).setSignallingOffline(true);
    }

    /**
     * Restores the page's network stack.
     *
     * @param {IFaultRuntime} runtime - The runtime.
     * @returns {Promise<void>}
     */
    async heal(runtime: IFaultRuntime): Promise<void> {
        await this._participant(runtime).setSignallingOffline(false);
    }
}
