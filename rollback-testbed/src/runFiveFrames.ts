import { RollbackSession } from '@domgame-netkit/rollback';
import { FRAMES_TO_PADDLE, BallAndPaddle, type Outcome, type PaddleInput, type BallState } from './ballAndPaddle';
import type { UdpDatagram } from './udp';

export type FiveFrameResult = {
	frame: number;
	stalledSteps: number[];
	state: BallState;
	outcome: Outcome;
};

/**
 * Deliver scheduled remote UDP packets then allow exactly five rendered-frame calls. There is no
 * socket and no sixth simulation frame: a valid five-frame result must be reconciled by the time
 * the ball reaches its paddle.
 */
export function runFiveFrames(datagrams: readonly UdpDatagram[]): FiveFrameResult {
	const sim = new BallAndPaddle();
	const session = new RollbackSession<BallState, PaddleInput>({
		sim,
		seats: 1,
		startFrame: 0,
		idleInput: 0,
		isCpu: () => false,
		maxRollbackFrames: FRAMES_TO_PADDLE - 1,
	});
	const stalledSteps: number[] = [];

	for (let step = 1; step <= FRAMES_TO_PADDLE; step++) {
		for (const datagram of datagrams) {
			if (datagram.arrivesAt !== step) continue;
			for (const { frame, input } of datagram.inputs) session.receiveRemoteInput(0, frame, input);
		}
		if (session.advance().stalled) stalledSteps.push(step);
	}

	const state = sim.fullState!;
	return { frame: session.frame, stalledSteps, state, outcome: state.outcome };
}
