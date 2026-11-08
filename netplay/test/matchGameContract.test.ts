// The match layer carries any game that describes itself as a `MatchGame` — the claim this library
// makes to anybody building on it: write the game, import the netplay. This file holds the layer to
// that claim with a game that shares nothing with a typical action game: a one-byte input, a config
// with no common fields, and a state that is two counters. If `MatchSession` or `RollbackDriver`
// quietly assume a two-byte input or a particular config shape, this stops passing.
import { describe, expect, it } from 'vitest';
import { MatchSession, RollbackDriver, seatOwners } from '../src/index.js';
import {
	room,
	Tally,
	tallyCfg as cfg,
	tallyGame,
	type TallyConfig,
	type TallyInput,
	type TallyState,
} from './fixtures.js';

function pair(hostCfg: TallyConfig, guestCfg: TallyConfig) {
	const { links } = room(['A', 'B']);
	const owners = seatOwners(['A', 'B'], 0);
	const base = { game: tallyGame, hostId: 'A', peerIds: ['A', 'B'], owners };
	const host = new MatchSession({ ...base, link: links.A!, isHost: true, config: hostCfg });
	const guest = new MatchSession({ ...base, link: links.B!, isHost: false, config: guestCfg });
	return { host, guest };
}

/** Machine `id`'s input for seat `seat` at frame `f` — deterministic, different per seat. */
const press = (seat: number, f: number) => (f * 7 + seat * 3) % 5;

describe('the match layer carries a game it was not written for', () => {
	it('adopts the host’s config, keeping this machine’s own controllers', () => {
		const { host, guest } = pair(cfg('host', 10, [0, -1]), cfg('guest', 99, [-1, 2]));
		host.declareReady();
		expect(guest.config).toEqual({
			seed: 'host',
			goal: 10,
			players: [
				{ controllerIndex: -1, label: 'one' },
				{ controllerIndex: 2, label: 'two' },
			],
		});
	});

	it('refuses a host config its own codec rejects', () => {
		const { host, guest } = pair(cfg('host', -1), cfg('guest'));
		host.declareReady();
		expect(guest.config).toBeNull();
		expect(guest.stage).toBe('init');
	});

	it('runs lockstep frames to the same state on both machines, one byte per input', () => {
		const { host, guest } = pair(cfg('s'), cfg('s'));
		host.declareReady();
		guest.declareReady();
		expect(host.stage).toBe('running');
		const machines = [
			{ ses: host, sim: new Tally(2), seat: 0 },
			{ ses: guest, sim: new Tally(2), seat: 1 },
		];
		for (let pass = 0; pass < 200 && machines.some((m) => m.sim.fullState.tick < 60); pass++) {
			for (const m of machines) {
				const f = m.sim.fullState.tick;
				if (f >= 60) continue;
				m.ses.sendLocalInput(
					f,
					[0, 1].map((s) => (s === m.seat ? press(s, f) : 0))
				);
				m.ses.flush();
				if (m.ses.have(f)) m.sim.processFrame(m.ses.inputsFor(f));
			}
		}
		expect(machines[0]!.sim.fullState).toEqual(machines[1]!.sim.fullState);
		expect(machines[0]!.sim.fullState.tick).toBe(60);
		// Every seat's input made it across, delayed by the session's input delay.
		expect(machines[0]!.sim.fullState.totals.every((t) => t > 0)).toBe(true);
	});

	it('drives the same game through RollbackDriver with the game’s own idle input', () => {
		const { host, guest } = pair(cfg('s'), cfg('s'));
		host.declareReady();
		guest.declareReady();
		const machines = [host, guest].map((ses, seat) => {
			const sim = new Tally(2);
			return { ses, sim, seat, driver: new RollbackDriver<TallyState, TallyInput>(ses, sim, 2, () => false) };
		});
		for (let pass = 0; pass < 400 && machines.some((m) => m.driver.confirmedFrame < 60); pass++) {
			for (const m of machines) {
				const f = m.sim.fullState.tick;
				m.driver.syncBudget();
				m.driver.advance([0, 1].map((s) => (s === m.seat ? press(s, f) : 0)));
				m.ses.flush();
			}
		}
		const a = machines[0]!.driver.stateAt(60);
		const b = machines[1]!.driver.stateAt(60);
		expect(a).toBeDefined();
		expect(a).toEqual(b);
	});
});
