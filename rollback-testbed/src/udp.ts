import type { PaddleInput } from './ballAndPaddle';

export type UdpDatagram = {
	/** Simulation step at which this datagram arrives; undefined means it was lost forever. */
	arrivesAt: number | undefined;
	/** A frame-numbered redundant input window, as an actual rollback wire packet would carry. */
	inputs: readonly { frame: number; input: PaddleInput }[];
};

/**
 * Produce the remote side's five tiny UDP packets. A packet repeats all input frames available to
 * it. Five values easily fit in the test packet, and the growing window lets a later packet repair
 * a lost earlier packet without smuggling in a reliable transport.
 */
export function remotePackets(
	inputs: readonly PaddleInput[],
	arrivals: readonly (number | undefined)[]
): UdpDatagram[] {
	return inputs.map((_, index) => ({
		arrivesAt: arrivals[index],
		inputs: inputs.slice(0, index + 1).map((input, offset) => ({ frame: offset + 1, input })),
	}));
}
