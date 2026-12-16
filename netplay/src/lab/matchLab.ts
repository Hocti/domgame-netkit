// A whole networked match in one process, on a clock that only moves when it is told to.
//
// Every machine here runs the real thing — a `MatchSession`, a `MatchRunner`, the game's own
// simulation — and only the two things a test cannot own are replaced: the wall clock, and the wire
// between machines. Ten minutes of a four-machine match over a 250 ms link with 15 % loss plays out
// in well under a second, and plays out identically every time.
//
// What a lab run answers, continuously and without being asked:
//
//  * **Sync** — every frame two machines have both confirmed has the same state on both.
//  * **Truth** — that state is the one the inputs the players really gave produce. Machines that
//    agree with each other on the wrong inputs are in sync and still broken.
//  * **Presentation** — every confirmed frame reached `present` once, in order. A frame's one-shot
//    facts (a score, the match ending) live on that frame alone.
//  * **Liveness** — how often the loop stalled and for how long, and what it took to get out.
//  * **Prediction** — how often a guess was wrong, how deep the rewind was, and how far what a
//    player was shown sat from what the frame turned out to be.
//
// The clock and the wire are structural ports so that this library depends on no transport.
// `netlobby`'s `VirtualClock({ auto: false })` and `Impairer` fit them as they are.
import type { SessionClock } from '@domgame-netkit/framesync';
import type { Simulatable } from '@domgame-netkit/rollback';
import type { MatchLink } from '../link.js';
import type { MatchConfigShape, MatchGame } from '../matchGame.js';
import { MatchRunner } from '../matchRunner.js';
import { MatchSession, seatOwners } from '../matchSession.js';
import type { MatchObserver } from '../observer.js';
import type { TickedState } from '../rollbackDriver.js';

/** Virtual time. `advance` runs everything that comes due on the way. */
export interface LabClock {
	now(): number;
	at(delayMs: number, task: () => void): void;
	advance(ms: number): void;
}

/**
 * The network between two machines: deliver later, maybe, maybe twice. Returns false when the
 * packet was dropped. A reliable packet must never be dropped or reordered — delay it instead.
 */
export interface LabWire {
	dispatch(from: string, to: string, mode: 'reliable' | 'unreliable', deliver: () => void): boolean;
}

export type LabMachineSpec<Input> = {
	id: string;
	/** How many human seats sit at this machine. Seats are numbered in machine order. */
	seats: number;
	/** What `seat`'s controller reads when it is sampled while this machine is on frame `tick`. */
	input(seat: number, tick: number): Input;
	/** Frame-loop period in ms — a display's refresh. Defaults to the game's frame length. */
	tickMs?: number;
	/** Virtual ms before this machine's loop first runs: two machines never share a vsync phase. */
	phaseMs?: number;
};

export type MatchLabOptions<Config extends MatchConfigShape, State extends TickedState, Input> = {
	game: MatchGame<Config, Input>;
	/** Build one machine's simulation from the match config it was handed. */
	createSim(config: Config): Simulatable<State, Input>;
	/** The host's config. `players` holds every human seat in machine order, then the CPU seats. */
	config: Config;
	/** The first machine is the host. */
	machines: readonly LabMachineSpec<Input>[];
	clock: LabClock;
	wire: LabWire;
	/** Can the transport send a datagram? Default true (Steam, WebRTC); false models a WebSocket. */
	unreliable?: boolean;
	topology?: 'mesh' | 'relay';
	maxUnreliableBytes?: number;
	tuning?: { inputDelay: number; rollbackFrames: number };
	/** The host's auto-tuner. Default: off when `tuning` is given, so a scenario runs on the numbers it names. */
	autoTuning?: { delay?: boolean; rollback?: boolean };
	peerTimeoutMs?: number;
	/**
	 * How far a frame as first shown sat from the frame as confirmed, in the game's own units (a
	 * paddle's distance, say). Asked once per confirmed frame; leave unset to skip the measure.
	 */
	error?(shown: State, confirmed: State): number;
	/** Every confirmed frame a machine presents, in order — for counting a game's one-shot effects. */
	presented?(machine: string, confirmed: State): void;
};

export type LabDivergence = {
	kind: 'state' | 'truth' | 'jump';
	frame: number;
	detail: string;
};

export type LabMachineReport = {
	id: string;
	alive: boolean;
	/** Newest simulated frame — speculative under rollback. */
	frame: number;
	/** Newest frame handed to `present`. */
	confirmedFrame: number;
	framesPresented: number;
	/** Confirmed frames that never reached `present`. */
	presentGaps: number;
	/** Frames handed to `present` twice, or out of order, with no hard jump in between. */
	presentRepeats: number;
	stalls: number;
	stalledTicks: number;
	longestStallMs: number;
	rollbacks: number;
	resimulatedFrames: number;
	maxRollbackDepth: number;
	framesHeld: number;
	/** Hard jumps this machine took (pause sync, resync, load, migration). */
	jumps: number;
	/** Match-wide resyncs this machine forced as host. */
	resyncs: number;
	stuckReports: number;
	/** Every way the protocol can say "we disagree": digest, checkpoint, pulse hash. */
	desyncReports: number;
	checkpointsRejected: number;
	peersLost: string[];
	packetsSent: number;
	bytesSent: number;
	packetsDropped: number;
	largestPacket: number;
	predictionError: { samples: number; mean: number; max: number };
	tuning: { inputDelay: number; rollbackFrames: number };
};

export type LabReport = {
	ms: number;
	machines: LabMachineReport[];
	divergences: LabDivergence[];
	/** The newest frame checked against every live machine — and against the truth, while that held. */
	verifiedThrough: number;
	/** The newest frame checked against the replayed real inputs; behind `verifiedThrough` once a
	 *  machine has left, after which a departed seat's input is the protocol's ruling, not a fact. */
	truthThrough: number;
};

type Handler = (from: string, ch: number, data: Uint8Array) => void;

/** One simulated machine. Everything public on it is something a scenario may poke. */
export class LabMachine<Config extends MatchConfigShape, State extends TickedState, Input> {
	readonly id: string;
	readonly session: MatchSession<Config, Input>;
	readonly runner: MatchRunner<State, Input, Simulatable<State, Input>, Config>;
	sim?: Simulatable<State, Input>;

	/** Out of the match for good: crashed, or left. */
	alive = true;
	/** Running but not being scheduled — a frozen tab. Packets queue and timers do not fire. */
	frozen = false;

	/** @internal */ readonly handlers = new Set<Handler>();
	/** @internal */ readonly inbox: (() => void)[] = [];
	/** @internal */ readonly confirmed = new Map<number, number>();
	/** @internal */ readonly truth = new Map<number, (Input | undefined)[]>();
	/** @internal */ epoch = 0;
	/** @internal */ readonly counts = {
		framesPresented: 0,
		presentGaps: 0,
		presentRepeats: 0,
		stalls: 0,
		stalledTicks: 0,
		longestStallMs: 0,
		rollbacks: 0,
		resimulatedFrames: 0,
		maxRollbackDepth: 0,
		framesHeld: 0,
		jumps: 0,
		resyncs: 0,
		stuckReports: 0,
		desyncReports: 0,
		checkpointsRejected: 0,
		packetsSent: 0,
		bytesSent: 0,
		packetsDropped: 0,
		largestPacket: 0,
		errorSamples: 0,
		errorSum: 0,
		errorMax: 0,
	};
	/** @internal */ readonly peersLost: string[] = [];
	/** What this machine was told about the others' connections: `interrupted m1`, `resumed m1`. */
	readonly connections: string[] = [];
	/** The stuck reports this machine printed, newest last — the evidence a failing scenario needs. */
	readonly stuckLog: string[] = [];

	private readonly lab: MatchLab<Config, State, Input>;
	private readonly spec: LabMachineSpec<Input>;
	private readonly shown = new Map<number, State>();
	private lastPresented = 0;
	private truthHead = -1;
	private stalledSince = -1;
	private hitchUntil = 0;

	/** @internal */
	constructor(lab: MatchLab<Config, State, Input>, spec: LabMachineSpec<Input>, index: number) {
		this.lab = lab;
		this.spec = spec;
		this.id = spec.id;
		const options = lab.options;
		// A per-machine origin: no two machines agree on what time it is, and `MatchRunner` reads a
		// timestamp of exactly 0 as "not started".
		const origin = 1000 + index * 7919;
		const now = (): number => options.clock.now() + origin;
		const clock: SessionClock = {
			wallNow: now,
			monotonicNow: now,
			repeat: (callback, intervalMs) => {
				let live = true;
				const arm = (): void =>
					options.clock.at(intervalMs, () => {
						if (!live || !this.alive) return;
						if (!this.frozen) callback();
						arm();
					});
				arm();
				return () => {
					live = false;
				};
			},
		};
		const link: MatchLink = {
			selfId: this.id,
			unreliableOk: options.unreliable ?? true,
			maxUnreliableBytes: options.maxUnreliableBytes ?? 1200,
			topology: options.topology,
			send: (to, ch, data, reliable) => lab.route(this, to, ch, data, reliable),
			onMessage: (handler) => {
				this.handlers.add(handler);
				return () => this.handlers.delete(handler);
			},
		};
		const counts = this.counts;
		const observer: MatchObserver = {
			stalling: () => {
				counts.stalledTicks++;
				if (this.stalledSince >= 0) return;
				this.stalledSince = options.clock.now();
				counts.stalls++;
			},
			progress: () => this.endStall(),
			settled: () => this.endStall(),
			rolledBack: (frames) => {
				counts.rollbacks++;
				counts.resimulatedFrames += frames;
				counts.maxRollbackDepth = Math.max(counts.maxRollbackDepth, frames);
			},
			frameHeld: () => counts.framesHeld++,
			resynced: () => counts.resyncs++,
			stuck: (report) => {
				counts.stuckReports++;
				this.stuckLog.push(report);
			},
			historyMismatch: () => counts.desyncReports++,
			checkpointMismatch: () => counts.desyncReports++,
			pulseMismatch: () => counts.desyncReports++,
			checkpointRejected: () => counts.checkpointsRejected++,
			pauseSyncRefused: () => counts.checkpointsRejected++,
		};

		const isHost = index === 0;
		this.session = new MatchSession<Config, Input>({
			game: options.game,
			link,
			isHost,
			hostId: lab.peerIds[0]!,
			peerIds: lab.peerIds,
			owners: lab.owners,
			config: options.config,
			clock,
			initialTuning: options.tuning,
			autoTuning: options.autoTuning ?? (options.tuning ? { delay: false, rollback: false } : undefined),
			peerTimeoutMs: options.peerTimeoutMs,
			observer,
		});
		this.runner = new MatchRunner<State, Input, Simulatable<State, Input>, Config>({
			frameSeconds: options.game.frameMs / 1000,
			now,
			observer,
			present: (state) => {
				this.present(state);
				return false;
			},
			onFrame: (state) => {
				// Per frame, not per tick: a machine that runs fifteen frames in one tick has let go of
				// the oldest rows by the time the tick is over.
				this.recordTruth(state.tick);
				if (options.error && !this.shown.has(state.tick)) this.shown.set(state.tick, state);
			},
			onJump: (state) => this.jumped(state),
		});
		this.runner.session = this.session;
		this.runner.wire(this.session);
		this.session.onStart(() => this.runner.start());
		this.session.onPauseChange((pause) => this.runner.pauseChanged(pause !== null));
		// What a game screen does with the same callback: a lost guest stops being waited for, and a
		// lost host is replaced by whoever the transport would have promoted.
		this.session.onConnection((id, state) => this.connections.push(`${state} ${id}`));
		this.session.onPeerLost((id, wasHost) => {
			this.peersLost.push(id);
			if (wasHost) lab.promote(this, id);
			else this.runner.dropPeer(id);
		});
	}

	/**
	 * @internal Start the handshake and the frame loop. Separate from construction because the
	 * host answers `onConfig` at once by publishing `init`, and every machine has to exist by then.
	 */
	boot(): void {
		const options = this.lab.options;
		this.session.onConfig((config) => {
			this.sim = options.createSim(config);
			this.runner.game = this.sim;
			this.session.declareReady();
		});
		const period = this.spec.tickMs ?? options.game.frameMs;
		const loop = (): void => {
			if (!this.alive) return;
			options.clock.at(period, loop);
			if (this.frozen || options.clock.now() < this.hitchUntil) return;
			this.step();
		};
		options.clock.at(this.spec.phaseMs ?? 0, loop);
	}

	/** This machine's loop is not called for `ms` — a GC pause, a throttled background tab. */
	hitch(ms: number): void {
		this.hitchUntil = this.lab.options.clock.now() + ms;
	}

	freeze(): void {
		this.frozen = true;
	}

	/** Wake a frozen machine: everything its socket buffered while it slept arrives at once. */
	thaw(): void {
		this.frozen = false;
		for (const deliver of this.inbox.splice(0)) deliver();
	}

	/** @internal */
	receive(from: string, ch: number, data: Uint8Array): void {
		if (!this.alive) return;
		const deliver = (): void => {
			for (const handler of [...this.handlers]) handler(from, ch, data);
		};
		if (this.frozen) this.inbox.push(deliver);
		else deliver();
	}

	/** @internal */
	stop(): void {
		this.alive = false;
		this.endStall();
		this.runner.dispose();
	}

	private step(): void {
		// A paused game stops calling its runner; the session's own timers carry the pause protocol.
		if (this.session.pause) return;
		const sim = this.sim;
		const owners = this.lab.owners;
		const idle = this.lab.options.game.idleInput;
		this.runner.advance(() => {
			const tick = sim!.fullState!.tick;
			return owners.map((owner, seat) => (owner === this.id ? this.spec.input(seat, tick) : idle));
		});
		if (sim) this.recordTruth(sim.fullState!.tick);
		this.lab.verify();
	}

	/**
	 * What this machine has committed its own seats to, read back from the session's own input rows:
	 * the only place that knows which row a sample landed in once the delay has moved mid-match.
	 */
	private recordTruth(tick: number): void {
		const seats = this.session.ownedSeats;
		const head = tick + this.session.inputDelay;
		// From the oldest row not read yet — or from `tick`, when a hard jump has re-founded the rows.
		for (let row = Math.min(this.truthHead + 1, tick); row <= head; row++) {
			const inputs = this.session.partialRowFor(row);
			// Not sampled yet (the match has not started): read it next time rather than skip it.
			if (!inputs || seats.some((seat) => inputs[seat] === undefined)) return;
			const mine = this.truth.get(row) ?? [];
			for (const seat of seats) mine[seat] = inputs[seat];
			this.truth.set(row, mine);
			this.truthHead = row;
		}
	}

	private present(state: State): void {
		const options = this.lab.options;
		const counts = this.counts;
		if (state.tick <= this.lastPresented) counts.presentRepeats++;
		else counts.presentGaps += state.tick - this.lastPresented - 1;
		this.lastPresented = state.tick;
		counts.framesPresented++;
		this.confirmed.set(state.tick, options.game.hashState(state));
		options.presented?.(this.id, state);
		const shown = this.shown.get(state.tick);
		if (shown && options.error) {
			const error = options.error(shown, state);
			counts.errorSamples++;
			counts.errorSum += error;
			counts.errorMax = Math.max(counts.errorMax, error);
		}
		for (const frame of this.shown.keys()) {
			if (frame > state.tick) break;
			this.shown.delete(frame);
		}
	}

	private jumped(state: State): void {
		this.counts.jumps++;
		this.lastPresented = state.tick;
		this.confirmed.clear();
		this.shown.clear();
		this.lab.jumped(this, state);
	}

	private endStall(): void {
		if (this.stalledSince < 0) return;
		const ms = this.lab.options.clock.now() - this.stalledSince;
		this.counts.longestStallMs = Math.max(this.counts.longestStallMs, ms);
		this.stalledSince = -1;
	}

	/** @internal */
	report(): LabMachineReport {
		const counts = this.counts;
		// A stall still open when the report is taken is the one that matters most.
		const open = this.stalledSince >= 0 ? this.lab.options.clock.now() - this.stalledSince : 0;
		return {
			id: this.id,
			alive: this.alive,
			frame: this.sim?.fullState?.tick ?? 0,
			confirmedFrame: this.lastPresented,
			framesPresented: counts.framesPresented,
			presentGaps: counts.presentGaps,
			presentRepeats: counts.presentRepeats,
			stalls: counts.stalls,
			stalledTicks: counts.stalledTicks,
			longestStallMs: Math.max(counts.longestStallMs, open),
			rollbacks: counts.rollbacks,
			resimulatedFrames: counts.resimulatedFrames,
			maxRollbackDepth: counts.maxRollbackDepth,
			framesHeld: counts.framesHeld,
			jumps: counts.jumps,
			resyncs: counts.resyncs,
			stuckReports: counts.stuckReports,
			desyncReports: counts.desyncReports,
			checkpointsRejected: counts.checkpointsRejected,
			peersLost: [...this.peersLost],
			packetsSent: counts.packetsSent,
			bytesSent: counts.bytesSent,
			packetsDropped: counts.packetsDropped,
			largestPacket: counts.largestPacket,
			predictionError: {
				samples: counts.errorSamples,
				mean: counts.errorSamples ? counts.errorSum / counts.errorSamples : 0,
				max: counts.errorMax,
			},
			tuning: { inputDelay: this.session.inputDelay, rollbackFrames: this.session.rollbackFrames },
		};
	}
}

export class MatchLab<Config extends MatchConfigShape, State extends TickedState, Input> {
	readonly options: MatchLabOptions<Config, State, Input>;
	readonly machines: LabMachine<Config, State, Input>[] = [];
	readonly peerIds: string[];
	/** Who drives each seat — a machine id, or null for a CPU seat. */
	readonly owners: (string | null)[];

	private readonly divergences: LabDivergence[] = [];
	private readonly reference: Simulatable<State, Input>;
	private readonly jumps: { frame: number; hash: number }[] = [];
	private readonly cuts = new Map<string, (() => void)[]>();
	private verifiedFrame = 0;
	private truthFrame = 0;
	private truthLive = true;
	private readonly startedAt: number;

	constructor(options: MatchLabOptions<Config, State, Input>) {
		this.options = options;
		this.startedAt = options.clock.now();
		this.peerIds = options.machines.map((machine) => machine.id);
		const humans = options.machines.flatMap((machine) => Array.from({ length: machine.seats }, () => machine.id));
		this.owners = seatOwners(humans, options.config.players.length - humans.length);
		if (this.owners.length !== options.config.players.length)
			throw new Error('MatchLab: config.players must hold every human seat, then the CPU seats.');
		this.reference = options.createSim(options.config);
		// One at a time, as real machines arrive: a session speaks from its constructor (the host's
		// first pulse), and what it says to a machine that is not there yet is simply lost.
		options.machines.forEach((spec, index) => this.machines.push(new LabMachine(this, spec, index)));
		for (const machine of this.machines) machine.boot();
	}

	get host(): LabMachine<Config, State, Input> {
		return this.machines.find((machine) => machine.alive && machine.session.isHostMachine) ?? this.machines[0]!;
	}

	machine(id: string): LabMachine<Config, State, Input> {
		const found = this.machines.find((machine) => machine.id === id);
		if (!found) throw new Error(`MatchLab: no machine ${id}`);
		return found;
	}

	/** Let `ms` of virtual time pass. */
	run(ms: number): void {
		this.options.clock.advance(ms);
	}

	/** Run until `done()` or `maxMs` has passed; returns whether it got there. */
	runUntil(done: () => boolean, maxMs: number, sliceMs = 10): boolean {
		for (let spent = 0; spent < maxMs; spent += sliceMs) {
			if (done()) return true;
			this.run(sliceMs);
		}
		return done();
	}

	/**
	 * The link between two machines goes dark, both ways. Datagrams are lost; a reliable packet is
	 * held and arrives, in order, when the link {@link heal}s — which is what TCP does with an outage.
	 */
	cut(a: string, b: string): void {
		for (const key of [`${a}>${b}`, `${b}>${a}`]) if (!this.cuts.has(key)) this.cuts.set(key, []);
	}

	heal(a: string, b: string): void {
		for (const key of [`${a}>${b}`, `${b}>${a}`]) {
			const held = this.cuts.get(key);
			this.cuts.delete(key);
			for (const send of held ?? []) send();
		}
	}

	/**
	 * A machine vanishes without a word. With `noticeMs`, every other machine learns it from the
	 * room that long afterwards (a closed socket); without, only the pulse can rule it gone.
	 */
	crash(id: string, noticeMs?: number): void {
		const gone = this.machine(id);
		const wasHost = gone.session.isHostMachine;
		gone.stop();
		this.rosterChanged();
		if (noticeMs === undefined) return;
		this.options.clock.at(noticeMs, () => {
			for (const machine of this.machines) {
				if (!machine.alive) continue;
				if (wasHost) this.promote(machine, id);
				else machine.runner.dropPeer(id);
			}
		});
	}

	/** A machine says it is leaving the match, then goes. */
	leave(id: string): void {
		const leaving = this.machine(id);
		leaving.session.declareLeaving();
		leaving.stop();
		this.rosterChanged();
	}

	/** @internal The oldest surviving machine inherits the match, as a lobby's own migration picks. */
	promote(machine: LabMachine<Config, State, Input>, lostHost: string): void {
		machine.runner.dropPeer(lostHost);
		const successor = this.machines.find((candidate) => candidate.alive);
		if (successor) machine.session.migrateHost(successor.id);
	}

	/** @internal */
	route(
		from: LabMachine<Config, State, Input>,
		to: 'all' | string,
		ch: number,
		data: Uint8Array,
		reliable: boolean
	): void {
		if (!from.alive) return;
		const unreliable = !reliable && (this.options.unreliable ?? true);
		const limit = this.options.maxUnreliableBytes ?? 1200;
		if (!reliable && data.byteLength > limit)
			throw new Error(`MatchLab: a ${data.byteLength}-byte datagram exceeds the ${limit}-byte limit`);
		const targets = to === 'all' ? this.machines.filter((machine) => machine !== from) : [this.machine(to)];
		for (const target of targets) {
			if (!target.alive) continue;
			const copy = data.slice();
			from.counts.packetsSent++;
			from.counts.bytesSent += copy.byteLength;
			from.counts.largestPacket = Math.max(from.counts.largestPacket, copy.byteLength);
			const send = (): void => {
				const delivered = this.options.wire.dispatch(
					from.id,
					target.id,
					unreliable ? 'unreliable' : 'reliable',
					() => target.receive(from.id, ch, copy)
				);
				if (!delivered) from.counts.packetsDropped++;
			};
			const held = this.cuts.get(`${from.id}>${target.id}`);
			if (!held) send();
			else if (unreliable) from.counts.packetsDropped++;
			else held.push(send);
		}
	}

	/** @internal */
	jumped(machine: LabMachine<Config, State, Input>, state: State): void {
		const hash = this.options.game.hashState(state);
		const index = machine.epoch++;
		const known = this.jumps[index];
		if (!known) {
			// The first machine to take a jump re-founds the reference on it: a hard jump replaces
			// the timeline, and the truth from here on is what follows from the published state.
			this.jumps.push({ frame: state.tick, hash });
			this.reference.restore(state);
			this.verifiedFrame = state.tick;
			if (this.truthLive) this.truthFrame = state.tick;
			return;
		}
		if (known.frame !== state.tick || known.hash !== hash)
			this.diverged(
				'jump',
				state.tick,
				`${machine.id} jumped to frame ${state.tick} (${hash}), the match to ${known.frame} (${known.hash})`
			);
	}

	/** @internal Compare every frame all live machines have confirmed, oldest first. */
	verify(): void {
		// A frozen machine confirms nothing while it sleeps, and one the host has ruled out is no
		// longer part of the match even if it wakes.
		const ruledOut = this.host.session.droppedPeers;
		if (ruledOut.length > 0) this.rosterChanged();
		const live = this.machines.filter(
			(machine) => machine.alive && !machine.frozen && !ruledOut.includes(machine.id)
		);
		if (live.length === 0 || live.some((machine) => machine.epoch !== this.jumps.length)) return;
		const game = this.options.game;
		for (;;) {
			const frame = this.verifiedFrame + 1;
			if (!live.every((machine) => machine.confirmed.has(frame))) return;
			const hashes = live.map((machine) => machine.confirmed.get(frame)!);
			const odd = hashes.findIndex((hash) => hash !== hashes[0]);
			if (odd >= 0) this.diverged('state', frame, `${live[0]!.id}=${hashes[0]} ${live[odd]!.id}=${hashes[odd]}`);
			if (this.truthLive) {
				// Row `frame - 1` is the input that turns state `frame - 1` into state `frame`.
				const row = this.owners.map((owner, seat) =>
					owner === null ? game.idleInput : this.machine(owner).truth.get(frame - 1)?.[seat]
				);
				const missing = row.indexOf(undefined);
				const owner = missing >= 0 ? this.machine(this.owners[missing]!) : undefined;
				if (owner && !live.includes(owner)) {
					// A machine that is asleep or gone cannot say what it committed.
					this.truthLive = false;
				} else if (owner) {
					this.truthLive = false;
					this.diverged(
						'truth',
						frame,
						`seat ${missing} was confirmed with an input its machine never committed`
					);
				} else {
					const truth = game.hashState(this.reference.processFrame(row as Input[]));
					if (truth === hashes[0]) this.truthFrame = frame;
					else {
						this.truthLive = false;
						this.diverged('truth', frame, `confirmed ${hashes[0]}, the real inputs give ${truth}`);
					}
				}
			}
			for (const machine of live) {
				machine.confirmed.delete(frame);
				machine.truth.delete(frame - 2);
			}
			this.verifiedFrame = frame;
		}
	}

	report(): LabReport {
		return {
			ms: this.options.clock.now() - this.startedAt,
			machines: this.machines.map((machine) => machine.report()),
			divergences: [...this.divergences],
			verifiedThrough: this.verifiedFrame,
			truthThrough: this.truthFrame,
		};
	}

	/** Stop every machine. The clock is the caller's. */
	dispose(): void {
		for (const machine of this.machines) if (machine.alive) machine.stop();
	}

	/** From here a departed seat's input is whatever the protocol rules it to be, so only agreement
	 *  between the survivors can still be checked. */
	private rosterChanged(): void {
		this.truthLive = false;
	}

	private diverged(kind: LabDivergence['kind'], frame: number, detail: string): void {
		// The first few are the cause; the rest are the same fault a frame later.
		if (this.divergences.length < 8) this.divergences.push({ kind, frame, detail });
	}
}
