import type { Simulatable } from '@domgame-netkit/rollback';

export const FRAMES_TO_PADDLE = 5;
export const BALL_Y = 2;

export type PaddleInput = -1 | 0 | 1;
export type Outcome = 'pending' | 'hit' | 'miss';

export type BallState = {
	tick: number;
	ballX: number;
	paddleY: number;
	outcome: Outcome;
};

/**
 * The smallest useful ball-and-paddle simulation: one ball, no diagonal movement, and just the right-side
 * paddle. The ball reaches that paddle on frame five. Inputs are intentionally one-dimensional
 * so a failure says something about rollback, rather than collision or rendering complexity.
 */
export class BallAndPaddle implements Simulatable<BallState, PaddleInput> {
	fullState: BallState | undefined = { tick: 0, ballX: 0, paddleY: 0, outcome: 'pending' };

	processFrame(inputs: readonly PaddleInput[]): BallState {
		const previous = this.fullState!;
		const paddleY = clamp(previous.paddleY + (inputs[0] ?? 0), 0, FRAMES_TO_PADDLE);
		const tick = previous.tick + 1;
		const ballX = previous.ballX + 1;
		const outcome = ballX === FRAMES_TO_PADDLE ? (paddleY === BALL_Y ? 'hit' : 'miss') : previous.outcome;
		this.fullState = { tick, ballX, paddleY, outcome };
		return this.fullState;
	}

	restore(state: BallState): void {
		this.fullState = { ...state };
	}
}

function clamp(value: number, min: number, max: number): number {
	return Math.min(max, Math.max(min, value));
}
