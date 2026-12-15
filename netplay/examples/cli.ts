// A whole two-machine match in one process: a counter game, an in-memory link, two sessions, two
// runners driven by a fake clock. Run with `npx tsx examples/cli.ts`.
import { MatchRunner, MatchSession, seatOwners, type MatchGame, type MatchLink } from '../src/index.js';

type Config = { seed?: string; players: { controllerIndex: number }[] };
type State = { tick: number; totals: number[] };

const counter: MatchGame<Config, number> = {
	frameMs: 1000 / 60,
	idleInput: 0,
	inputCodec: {
		bytes: 1,
		encode: (input, out, offset) => void (out[offset] = input),
		decode: (data, offset) => data[offset],
	},
	configCodec: { encode: (c) => c, decode: (v) => v as Config },
	hashState: (state) => (state as State).totals.reduce((h, n) => Math.imul(h ^ n, 16777619) >>> 0, 2166136261),
};

class Counter {
	fullState: State = { tick: 0, totals: [0, 0] };
	processFrame(inputs: readonly number[]): State {
		return (this.fullState = {
			tick: this.fullState.tick + 1,
			totals: this.fullState.totals.map((t, i) => t + inputs[i]!),
		});
	}
	restore(state: State): void {
		this.fullState = state;
	}
}

/** Two linked ports that deliver synchronously — a real game passes its transport's adapter. */
function room(ids: string[]): Record<string, MatchLink> {
	const boxes = new Map(ids.map((id) => [id, [] as ((from: string, ch: number, data: Uint8Array) => void)[]]));
	return Object.fromEntries(
		ids.map((id) => [
			id,
			{
				selfId: id,
				unreliableOk: true,
				maxUnreliableBytes: 1200,
				send: (to, ch, data) => {
					for (const t of to === 'all' ? ids.filter((x) => x !== id) : [to])
						for (const cb of boxes.get(t)!) cb(id, ch, data.slice());
				},
				onMessage: (cb) => {
					boxes.get(id)!.push(cb);
					return () => boxes.get(id)!.splice(boxes.get(id)!.indexOf(cb), 1);
				},
			} satisfies MatchLink,
		])
	);
}

const links = room(['A', 'B']);
let now = 1;
const config: Config = { seed: 'demo', players: [{ controllerIndex: 0 }, { controllerIndex: 0 }] };
const machines = (['A', 'B'] as const).map((id, seat) => {
	const session = new MatchSession({
		game: counter,
		link: links[id]!,
		isHost: id === 'A',
		hostId: 'A',
		peerIds: ['A', 'B'],
		owners: seatOwners(['A', 'B'], 0),
		config,
	});
	const runner = new MatchRunner<State, number>({ frameSeconds: 1 / 60, present: () => false, now: () => now });
	runner.session = session;
	runner.game = new Counter();
	runner.wire(session);
	session.onStart(() => runner.start());
	return { runner, sample: () => [seat + 1, seat + 1] };
});
for (const m of machines) m.runner.session!.declareReady();
for (let tick = 0; tick < 120; tick++) {
	now += 1000 / 60;
	for (const m of machines) m.runner.advance(m.sample);
}
for (const m of machines) console.log(m.runner.game!.fullState!.tick, m.runner.game!.fullState!.totals);
for (const m of machines) m.runner.dispose();
