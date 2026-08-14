import { logger } from '../logger';
import { errorMessage } from '../util';

import { Fault, IFaultRuntime } from './types';

const log = logger.child('faults');

/**
 * Restarts the bridge container.
 *
 * Unlike the other faults this is an event rather than a state: injection is the restart itself, and
 * healing waits for the bridge to report healthy again. What is under test is whether Jicofo notices,
 * allocates a conference on the restarted bridge and re-invites every client — and how long all of
 * that takes. A deployment that never recovers from this looks identical to a healthy one until the
 * moment a bridge is redeployed.
 */
export class JvbRestartFault extends Fault {
    /**
     * @returns {string} The description.
     */
    override describe(): string {
        return 'bridge restarted';
    }

    /**
     * Restarts the bridge.
     *
     * @param {IFaultRuntime} runtime - The runtime.
     * @returns {Promise<void>}
     */
    async inject(runtime: IFaultRuntime): Promise<void> {
        await runtime.sut.restartBridge();
    }

    /**
     * Waits for the bridge to report healthy again.
     *
     * @param {IFaultRuntime} runtime - The runtime.
     * @returns {Promise<void>}
     */
    async heal(runtime: IFaultRuntime): Promise<void> {
        try {
            await runtime.sut.waitForBridgeHealthy(this.spec.impact.recoveryBudgetMs);
        } catch (error) {
            // Not fatal on its own. Whether an unrecovered bridge fails the run is for the SLO
            // evaluation to decide, and it needs the samples to make that call.
            log.warn(`The bridge did not report healthy after being restarted: ${errorMessage(error)}`);
        }
    }
}
