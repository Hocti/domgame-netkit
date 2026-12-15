// `RollbackDriver` against hand-built session stubs: the lifecycle rules that are easy to get
// subtly wrong and invisible in a full match — importing already-sampled input on a live arm,
// dropping every seat of a departed machine, and keeping the session's input map bounded.
import { describe, expect, it, vi } from 'vitest';
import { RollbackDriver, type MatchSession } from '../src/index.js';
import { Tally, tallyGame, type TallyConfig, type TallyInput, type TallyState } from './fixtures.js';

type TallySession = MatchSession<TallyConfig, TallyInput>;

function atTick(tick: number, seats = 2): Tally {
	const game = new Tally(seats);
	for (let f = 0; f < tick; f++) game.processFrame(Array.from({ length: seats }, () => 0));
	return game;
}

describe('RollbackDriver P0 lifecycle', () => {
	it('imports already-sampled live inputs instead of overwriting the delay window with idle', () => {
		const game = atTick(12);
		const reference = atTick(12);
		const held: TallyInput = 4;
		const match = {
			game: tallyGame,
			inputDelay: 3,
			rollbackFrames: 4,
			ownedSeats: [],
			droppedPeers: [],
			sendLocalInput: vi.fn(),
			forget: vi.fn(),
			partialRowFor: (row: number) => (row === 12 ? [held, 0] : undefined),
			seatsForPeer: () => [],
		} as unknown as TallySession;

		const driver = new RollbackDriver<TallyState, TallyInput>(match, game, 2, () => false);
		const result = driver.advance([0, 0]);
		expect(result).not.toBe('stall');
		reference.processFrame([held, 0]);
		expect(result).toEqual(reference.fullState);
	});

	it('drops every seat of a departed peer so rollback does not stall at its budget', () => {
		const game = new Tally(2);
		const rows = new Map<number, (TallyInput | undefined)[]>();
		const match = {
			game: tallyGame,
			inputDelay: 1,
			rollbackFrames: 0,
			ownedSeats: [0],
			droppedPeers: [],
			sendLocalInput: (frame: number, inputs: readonly TallyInput[]) =>
				rows.set(frame + 1, [inputs[0]!, undefined]),
			forget: vi.fn(),
			partialRowFor: (row: number) => rows.get(row),
			seatsForPeer: (id: string) => (id === 'remote' ? [1] : []),
		} as unknown as TallySession;

		const driver = new RollbackDriver<TallyState, TallyInput>(match, game, 2, () => false);
		// Row 0 is the bootstrap row every machine agrees is idle; the remote seat owes row 1.
		expect(driver.advance([0, 0])).not.toBe('stall');
		expect(driver.advance([0, 0])).toBe('stall');
		driver.dropPeer('remote');
		expect(driver.advance([0, 0])).not.toBe('stall');
	});

	it('keeps MatchSession input rows bounded to the rollback retention horizon', () => {
		const game = new Tally(1);
		const rows = new Map<number, (TallyInput | undefined)[]>();
		const match = {
			game: tallyGame,
			inputDelay: 1,
			rollbackFrames: 4,
			ownedSeats: [0],
			droppedPeers: [],
			sendLocalInput: (frame: number, inputs: readonly TallyInput[]) => rows.set(frame + 1, [inputs[0]!]),
			partialRowFor: (frame: number) => rows.get(frame),
			seatsForPeer: () => [],
			forget: (before: number) => {
				for (const frame of rows.keys()) if (frame < before) rows.delete(frame);
			},
		} as unknown as TallySession;

		const driver = new RollbackDriver<TallyState, TallyInput>(match, game, 1, () => false);
		for (let i = 0; i < 100; i++) expect(driver.advance([0])).not.toBe('stall');
		// Four rollback frames + one engine slack + the next sampled input, not 100 frames.
		expect(rows.size).toBeLessThanOrEqual(7);
	});
});
