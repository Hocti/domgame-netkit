// The world the lab tests run in: `netlobby`'s virtual clock and impairment engine, and the neutral
// tally game at 60 Hz with a controller that behaves like a hand — held for a while, then changed.
import { Impairer, Rng, VirtualClock, type LinkImpair } from '@domgame-netkit/netlobby';
import { MatchLab, type LabMachineSpec } from '../src/lab/index.js';
import { Tally, tallyGame, type TallyConfig, type TallyInput, type TallyState } from './fixtures.js';

export const lab60 = { ...tallyGame, frameMs: 1000 / 60 };

/** A seat's stick: holds a value for a dozen frames, then moves — different for every seat. */
export function heldInput(seat: number, tick: number): TallyInput {
	const phase = Math.floor((tick + seat * 5) / 12);
	return (phase * 37 + seat * 11) % 200;
}

/** A stick that changes every single frame: the worst case a "repeat the last input" guess has. */
export function twitchInput(seat: number, tick: number): TallyInput {
	return (tick * 7 + seat * 13) % 200;
}

export type WorldOptions = {
	seed: string;
	impair: LinkImpair;
	/** Human seats per machine, host first. */
	machines: number[];
	cpuSeats?: number;
	tuning?: { inputDelay: number; rollbackFrames: number };
	unreliable?: boolean;
	peerTimeoutMs?: number;
	topology?: 'mesh' | 'relay';
	input?: (seat: number, tick: number) => TallyInput;
	/** Per-machine overrides, by index. */
	specs?: Partial<LabMachineSpec<TallyInput>>[];
};

export function world(options: WorldOptions) {
	const clock = new VirtualClock({ auto: false });
	const impairer = new Impairer(clock, new Rng(options.seed), options.impair);
	const humans = options.machines.reduce((sum, seats) => sum + seats, 0);
	const seats = humans + (options.cpuSeats ?? 0);
	const config: TallyConfig = {
		seed: options.seed,
		goal: 0,
		players: Array.from({ length: seats }, (_, index) => ({ controllerIndex: -1, label: `seat ${index}` })),
	};
	const lab = new MatchLab<TallyConfig, TallyState, TallyInput>({
		game: lab60,
		createSim: (cfg) => new Tally(cfg.players.length),
		config,
		machines: options.machines.map((count, index) => ({
			id: `m${index}`,
			seats: count,
			input: options.input ?? heldInput,
			// No two displays share a vsync phase.
			phaseMs: index * 5.3,
			...options.specs?.[index],
		})),
		clock,
		wire: impairer,
		tuning: options.tuning,
		unreliable: options.unreliable,
		peerTimeoutMs: options.peerTimeoutMs,
		topology: options.topology,
		error: (shown, confirmed) =>
			shown.totals.reduce((sum, total, seat) => sum + Math.abs(total - confirmed.totals[seat]!), 0),
	});
	return { lab, clock, impairer };
}
