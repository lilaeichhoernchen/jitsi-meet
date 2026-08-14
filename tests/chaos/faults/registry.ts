import { FaultType, IScheduledFault } from '../types';

import { CpuThrottleFault, WebsocketInterruptFault } from './client';
import { BandwidthLimitFault, NicDownFault, PacketLatencyFault, PacketLossFault, UdpBlockFault } from './network';
import { JvbRestartFault } from './server';
import { Fault } from './types';

/**
 * Maps a fault type to its implementation.
 *
 * Exhaustive by construction: the record is keyed by `FaultType`, so adding a member to that union
 * without adding an implementation here is a compile error.
 */
const IMPLEMENTATIONS: Record<FaultType, new (spec: IScheduledFault) => Fault> = {
    bandwidth_limit: BandwidthLimitFault,
    cpu_throttle: CpuThrottleFault,
    jvb_restart: JvbRestartFault,
    nic_down: NicDownFault,
    packet_latency: PacketLatencyFault,
    packet_loss: PacketLossFault,
    udp_block: UdpBlockFault,
    websocket_interrupt: WebsocketInterruptFault
};

/**
 * Builds the fault described by a schedule entry.
 *
 * @param {IScheduledFault} spec - The schedule entry.
 * @returns {Fault} The fault.
 */
export function createFault(spec: IScheduledFault): Fault {
    return new IMPLEMENTATIONS[spec.type](spec);
}

/** Every fault type the harness can inject. */
export const ALL_FAULT_TYPES = Object.keys(IMPLEMENTATIONS) as FaultType[];
