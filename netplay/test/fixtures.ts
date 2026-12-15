// Neutral games and in-memory links for the protocol tests. Nothing here is any real game.
//
// - **stick** — a two-axis, two-button input packed into two bytes (each axis −4…4 in a nibble,
//   each button a bit), the shape a typical action game sends. The packet-size and malformed-input
//   tests need a real fixed-width codec with values it can *reject*.
// - **tally** — a one-byte input that each seat adds to its own counter. The smallest simulation
//   that is deterministic, frame-numbered, and makes a desync visible as a number.
import type { FixedInputCodec, ValueCodec } from '@domgame-netkit/framesync';
import type { MatchGame, MatchLink } from '../src/index.js';

/** FNV-1a over JSON — canonical enough for the plain, key-stable fixtures used here. */
export function fnvHash(value: unknown): number {
	const text = JSON.stringify(value) ?? 'undefined';
	let h = 2166136261;
	for (let i = 0; i < text.length; i++) {
		h ^= text.charCodeAt(i);
		h = Math.imul(h, 16777619);
	}
	return h >>> 0;
}

//stick==========================================================================

export type StickInput = { x: number; y: number; a: boolean; b: boolean };
export type StickConfig = { seed?: string; players: { controllerIndex: number; color: string }[] };

const AXIS_MAX = 4;

export const stickInputCodec: FixedInputCodec<StickInput> = {
	bytes: 2,
	encode(input, output, offset) {
		output[offset] = (input.x + AXIS_MAX) | ((input.y + AXIS_MAX) << 4);
		output[offset + 1] = (input.a ? 1 : 0) | (input.b ? 2 : 0);
	},
	decode(data, offset) {
		const axes = data[offset]!;
		const buttons = data[offset + 1]!;
		if ((axes & 0xf) > AXIS_MAX * 2 || axes >> 4 > AXIS_MAX * 2 || (buttons & ~3) !== 0) return undefined;
		return { x: (axes & 0xf) - AXIS_MAX, y: (axes >> 4) - AXIS_MAX, a: !!(buttons & 1), b: !!(buttons & 2) };
	},
};

const stickConfigCodec: ValueCodec<StickConfig> = {
	encode: (config) => config,
	decode(value) {
		const c = value as StickConfig;
		if (typeof c !== 'object' || c === null || !Array.isArray(c.players)) return undefined;
		if (!c.players.every((p) => typeof p?.controllerIndex === 'number' && typeof p.color === 'string'))
			return undefined;
		return c;
	},
};

export const STICK_IDLE: StickInput = { x: 0, y: 0, a: false, b: false };

export const stickGame: MatchGame<StickConfig, StickInput> = {
	frameMs: 1000 / 60,
	idleInput: STICK_IDLE,
	inputCodec: stickInputCodec,
	configCodec: stickConfigCodec,
	hashState: fnvHash,
	describeInput: (ip) => `${ip.x},${ip.y}${ip.a ? '+a' : ''}${ip.b ? '+b' : ''}`,
};

export const stickCfg = (seed: string, players: number): StickConfig => ({
	seed,
	players: Array.from({ length: players }, () => ({ controllerIndex: -1, color: '#fff' })),
});

export const ip = (x: number, y = 0, a = false, b = false): StickInput => ({ x, y, a, b });

//tally==========================================================================

export type TallyConfig = { seed?: string; goal: number; players: { controllerIndex: number; label: string }[] };
export type TallyInput = number; // 0..255
export type TallyState = { tick: number; totals: number[] };

const tallyConfigCodec: ValueCodec<TallyConfig> = {
	encode: (c) => c,
	decode(v) {
		const c = v as TallyConfig;
		if (typeof c !== 'object' || c === null || !Array.isArray(c.players)) return undefined;
		if (typeof c.goal !== 'number' || c.goal < 0) return undefined;
		return c;
	},
};

export const tallyGame: MatchGame<TallyConfig, TallyInput> = {
	frameMs: 1000 / 30,
	idleInput: 0,
	inputCodec: {
		bytes: 1,
		encode(input, out, offset) {
			out[offset] = input;
		},
		decode: (data, offset) => data[offset],
	},
	configCodec: tallyConfigCodec,
	hashState: fnvHash,
	describeInput: (n) => `+${n}`,
};

/** The whole simulation: every seat's input is added to its own counter. */
export class Tally {
	fullState: TallyState;
	constructor(seats: number) {
		this.fullState = { tick: 0, totals: Array.from({ length: seats }, () => 0) };
	}
	processFrame(inputs: readonly TallyInput[]): TallyState {
		this.fullState = {
			tick: this.fullState.tick + 1,
			totals: this.fullState.totals.map((t, i) => t + (inputs[i] ?? 0)),
		};
		return this.fullState;
	}
	restore(state: TallyState): void {
		this.fullState = state;
	}
}

export const tallyCfg = (seed: string, goal = 10, pads: [number, number] = [-1, -1]): TallyConfig => ({
	seed,
	goal,
	players: [
		{ controllerIndex: pads[0], label: 'one' },
		{ controllerIndex: pads[1], label: 'two' },
	],
});

//links==========================================================================

/**
 * A room of `MatchLink`s wired to each other, delivering synchronously.
 *
 * Synchronous on purpose: latency is a transport's impairment engine's job. What the protocol
 * tests check is the *ordering* the protocol imposes, which has to hold at every latency including
 * zero — and a zero-latency world is the one where a missing handshake step is hardest to notice.
 */
export function room(ids: string[]): { links: Record<string, MatchLink>; drop: (id: string) => void } {
	const boxes = new Map<string, ((from: string, ch: number, data: Uint8Array) => void)[]>();
	const dropped = new Set<string>();
	const links: Record<string, MatchLink> = {};
	for (const id of ids) {
		boxes.set(id, []);
		links[id] = {
			selfId: id,
			unreliableOk: true,
			maxUnreliableBytes: 1200,
			send: (to, ch, data, _reliable) => {
				if (dropped.has(id)) return;
				const targets = to === 'all' ? ids.filter((x) => x !== id) : [to];
				// A copy, as the real transport promises: callers may reuse one scratch buffer.
				for (const t of targets) {
					if (dropped.has(t)) continue;
					for (const cb of boxes.get(t) ?? []) cb(id, ch, data.slice());
				}
			},
			onMessage: (cb) => {
				boxes.get(id)!.push(cb);
				return () => {
					const list = boxes.get(id)!;
					list.splice(list.indexOf(cb), 1);
				};
			},
		};
	}
	return { links, drop: (id) => dropped.add(id) };
}
