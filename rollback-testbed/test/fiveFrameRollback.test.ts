import { describe, expect, it } from 'vitest';
import { BALL_Y, FRAMES_TO_PADDLE, type Outcome, type PaddleInput } from '../src/ballAndPaddle';
import { runFiveFrames } from '../src/runFiveFrames';
import { remotePackets } from '../src/udp';

const hitInputs: readonly PaddleInput[] = [1, 1, 0, 0, 0];
const missInputs: readonly PaddleInput[] = [1, 0, 0, 0, 0];

function onTime(inputs: readonly PaddleInput[]) {
	return runFiveFrames(remotePackets(inputs, [1, 2, 3, 4, 5]));
}

/** Every legal delay/loss placement for packets 1–4. Packet 5 is deliberately delivered at
 * frame 5 and contains the full redundant window, so every original remote command is eventually
 * known before the ball reaches the paddle. This is 6 × 5 × 4 × 3 = 360 hostile but recoverable
 * UDP schedules. */
function recoverableSchedules(): (number | undefined)[][] {
	const schedules: (number | undefined)[][] = [];
	for (const one of [undefined, 1, 2, 3, 4, 5]) {
		for (const two of [undefined, 2, 3, 4, 5]) {
			for (const three of [undefined, 3, 4, 5]) {
				for (const four of [undefined, 4, 5]) schedules.push([one, two, three, four, 5]);
			}
		}
	}
	return schedules;
}

describe('five-frame remote-UDP rollback testbed', () => {
	it.each([
		['hit', hitInputs, 'hit'],
		['miss', missInputs, 'miss'],
	] as const)(
		'matches the on-time %s result through every recoverable delay/loss schedule',
		(_, inputs, expected) => {
			const reference = onTime(inputs);
			expect(reference).toMatchObject({
				frame: FRAMES_TO_PADDLE,
				stalledSteps: [],
				outcome: expected satisfies Outcome,
			});

			const schedules = recoverableSchedules();
			expect(schedules).toHaveLength(360);
			for (const arrivals of schedules) {
				const actual = runFiveFrames(remotePackets(inputs, arrivals));
				expect(actual, `arrivals: ${String(arrivals)}`).toEqual(reference);
			}
		}
	);

	it('keeps the real remote input authoritative when late input changes a predicted miss into a hit', () => {
		const delayed = runFiveFrames(remotePackets(hitInputs, [undefined, undefined, undefined, undefined, 5]));
		expect(delayed).toMatchObject({
			frame: FRAMES_TO_PADDLE,
			stalledSteps: [],
			outcome: 'hit',
			state: { paddleY: BALL_Y },
		});
	});

	it('stalls before deciding the point when a permanently lost early command cannot be repaired', () => {
		// No later packet carries frame 1, so it cannot be declared equivalent to a successful hit.
		const result = runFiveFrames(
			remotePackets(hitInputs, [undefined, undefined, 3, 4, 5]).map((packet) => ({
				...packet,
				inputs: packet.inputs.filter(({ frame }) => frame !== 1),
			}))
		);

		expect(result).toMatchObject({ frame: FRAMES_TO_PADDLE - 1, stalledSteps: [5], outcome: 'pending' });
	});
});
