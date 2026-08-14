import { ClientFleet } from '../infra/clients';
import { NetemController } from '../infra/netem';
import { Sut } from '../infra/sut';
import { ChaosParticipant } from '../participants/ChaosParticipant';
import { IScheduledFault } from '../types';

/** Everything a fault needs in order to reach its target. */
export interface IFaultRuntime {
    /** The browser containers of the running scenario. */
    fleet: ClientFleet;

    /** Shared `tc` state, so overlapping impairments on one interface compose correctly. */
    netem: NetemController;

    /** The participants of the running scenario. */
    participants: readonly ChaosParticipant[];

    /** The deployment under test. */
    sut: Sut;
}

/**
 * One injectable fault.
 *
 * A fault is created from its schedule entry and is responsible for exactly two transitions: making
 * the deployment worse, and putting it back. Two properties beyond that matter to the runner:
 *
 *   * `unavailableReason` lets a fault decline to run in an environment it cannot reach, so the
 *     report says "skipped, because the bridge is not managed by the harness" instead of quietly
 *     recording a pass.
 *   * `breaksControlChannel` tells the runner that it will lose contact with the affected browsers,
 *     so the resulting gap in sampling is recorded as expected rather than as a finding.
 */
export abstract class Fault {
    /** The schedule entry this fault was created from. */
    readonly spec: IScheduledFault;

    /**
     * @param {IScheduledFault} spec - The schedule entry.
     */
    constructor(spec: IScheduledFault) {
        this.spec = spec;
    }

    /**
     * Whether injecting this fault also cuts the harness off from the affected browsers.
     *
     * @returns {boolean} True when sampling will be interrupted.
     */
    get breaksControlChannel(): boolean {
        return false;
    }

    /**
     * A one-line description for logs and the report.
     *
     * @returns {string} The description.
     */
    abstract describe(): string;

    /**
     * Makes the deployment worse.
     *
     * @param {IFaultRuntime} runtime - Access to the fleet, the deployment and shared `tc` state.
     * @returns {Promise<void>}
     */
    abstract inject(runtime: IFaultRuntime): Promise<void>;

    /**
     * Undoes whatever `inject` did.
     *
     * Must be safe to call when injection failed part way through, and safe to call twice.
     *
     * @param {IFaultRuntime} runtime - Access to the fleet, the deployment and shared `tc` state.
     * @returns {Promise<void>}
     */
    abstract heal(runtime: IFaultRuntime): Promise<void>;

    /**
     * Why this fault cannot run here, or null when it can.
     *
     * @param {IFaultRuntime} runtime - Access to the fleet and the deployment.
     * @returns {string | null} The reason, or null.
     */
    unavailableReason(runtime: IFaultRuntime): string | null {
        if (this.spec.scope === 'bridge' && !runtime.sut.supportsServerFaults) {
            return 'the bridge container is not managed by the harness (CHAOS_SUT=external)';
        }

        return null;
    }

    /**
     * The participants whose media path this fault can affect.
     *
     * Recorded in the report so that an outage can be checked against the set of participants the
     * fault could plausibly explain.
     *
     * @param {IFaultRuntime} runtime - Access to the participants.
     * @returns {string[]} Participant names.
     */
    affected(runtime: IFaultRuntime): string[] {
        switch (this.spec.scope) {
        case 'participant':
            return [ this.spec.target ];
        case 'client-group': {
            const group = this._groupIndex();

            return runtime.participants.filter(p => p.group.index === group).map(p => p.name);
        }
        case 'bridge':
            // Everyone whose media crosses the bridge, which is everyone unless the conference has
            // migrated to peer-to-peer. Whether it had is resolved during analysis, from the samples.
            return runtime.participants.map(p => p.name);
        default:
            return [];
        }
    }

    /**
     * The one-based client group index this fault targets.
     *
     * @returns {number} The index.
     */
    protected _groupIndex(): number {
        const index = Number.parseInt(this.spec.target, 10);

        if (!Number.isInteger(index)) {
            throw new Error(`Fault ${this.spec.id} has a non-numeric client group target "${this.spec.target}"`);
        }

        return index;
    }

    /**
     * The participant this fault targets.
     *
     * @param {IFaultRuntime} runtime - Access to the participants.
     * @returns {ChaosParticipant} The participant.
     */
    protected _participant(runtime: IFaultRuntime): ChaosParticipant {
        const participant = runtime.participants.find(p => p.name === this.spec.target);

        if (!participant) {
            throw new Error(`Fault ${this.spec.id} targets unknown participant "${this.spec.target}"`);
        }

        return participant;
    }

    /**
     * Reads a numeric parameter.
     *
     * @param {string} name - The parameter name.
     * @returns {number} The value.
     */
    protected _number(name: string): number {
        const value = this.spec.params[name];

        if (typeof value !== 'number') {
            throw new Error(`Fault ${this.spec.id} is missing the numeric parameter "${name}"`);
        }

        return value;
    }
}
