// Whole matches on virtual time: real `MatchSession`s and `MatchRunner`s on every machine, over
// `netlobby`'s impairment engine. Each scenario is checked the same way — every frame two machines
// both confirmed is the same frame, it is the frame the players' real inputs produce, and every
// confirmed frame was presented once — and then for what that scenario is about.
import { describe, expect, it } from 'vitest';
import { PRESETS, type LinkImpair } from '@domgame-netkit/netlobby';
import type { LabReport } from '../src/lab/index.js';
import { twitchInput, world } from './labWorld.js';

const LOCKSTEP = { inputDelay: 3, rollbackFrames: 0 };
const ROLLBACK = { inputDelay: 2, rollbackFrames: 6 };
const DEEP = { inputDelay: 1, rollbackFrames: 10 };

/** In sync, true, and presented in order — what every run must be, whatever else happened to it. */
function sound(report: LabReport): LabReport {
	expect(report.divergences).toEqual([]);
	for (const machine of report.machines) {
		expect(machine.presentGaps, `${machine.id} skipped confirmed frames`).toBe(0);
		expect(machine.presentRepeats, `${machine.id} presented a frame twice`).toBe(0);
		expect(machine.desyncReports, `${machine.id} reported a desync`).toBe(0);
		expect(machine.checkpointsRejected, `${machine.id} rejected a checkpoint`).toBe(0);
	}
	return report;
}

/** …and nothing had to be repaired: no stuck report, no hard jump, the truth checked to the end. */
function undisturbed(report: LabReport): LabReport {
	sound(report);
	for (const machine of report.machines) {
		expect(machine.stuckReports, `${machine.id} went stuck`).toBe(0);
		expect(machine.jumps, `${machine.id} was hard-jumped`).toBe(0);
	}
	expect(report.truthThrough).toBe(report.verifiedThrough);
	return report;
}

describe('a match over an impaired datagram link', () => {
	const cases = (['lan', 'good', 'bad', 'awful'] as const).flatMap((preset) =>
		[LOCKSTEP, ROLLBACK, DEEP].flatMap((tuning) => ['a', 'b', 'c'].map((seed) => ({ preset, tuning, seed })))
	);
	it.each(cases)(
		'$preset, delay $tuning.inputDelay / predict $tuning.rollbackFrames, seed $seed',
		({ preset, tuning, seed }) => {
			const { lab } = world({ seed: `${preset}-${seed}`, impair: PRESETS[preset], machines: [1, 1], tuning });
			lab.run(20_000);
			const report = undisturbed(lab.report());
			// Slow motion is allowed — a link slower than the tuning covers runs the match slower — but a
			// match that has stopped is not.
			expect(report.verifiedThrough).toBeGreaterThan(200);
			lab.dispose();
		}
	);

	it('reordering and duplicates on every third packet change nothing', () => {
		const nasty: LinkImpair = { latencyMs: 80, jitterMs: 60, lossPct: 30, reorderPct: 30, dupPct: 20 };
		const { lab } = world({ seed: 'nasty', impair: nasty, machines: [1, 1, 1], tuning: DEEP });
		lab.run(30_000);
		expect(undisturbed(lab.report()).verifiedThrough).toBeGreaterThan(1500);
		lab.dispose();
	});

	it('a stick that changes every frame is mispredicted constantly and still agrees', () => {
		const { lab } = world({
			seed: 'twitch',
			impair: PRESETS.bad,
			machines: [1, 1],
			tuning: DEEP,
			input: twitchInput,
		});
		lab.run(20_000);
		const report = undisturbed(lab.report());
		expect(report.machines[0]!.rollbacks).toBeGreaterThan(500);
		lab.dispose();
	});

	it('repairs a link that loses in one direction only, without a resync', () => {
		const { lab, impairer } = world({ seed: 'one-way', impair: PRESETS.good, machines: [1, 1], tuning: ROLLBACK });
		impairer.setLink('m1', 'm0', { latencyMs: 60, jitterMs: 20, lossPct: 60, reorderPct: 5, dupPct: 2 });
		lab.run(20_000);
		expect(undisturbed(lab.report()).verifiedThrough).toBeGreaterThan(1000);
		lab.dispose();
	});

	it('loses every datagram both ways and still plays: the reliable stream carries every row', () => {
		// Without it both machines stopped by frame 15 and waited for the stuck watchdog. The
		// reliable path here pays a retransmit on every packet too, so lockstep gets a delay to match.
		for (const tuning of [{ inputDelay: 5, rollbackFrames: 0 }, ROLLBACK]) {
			const { lab, impairer } = world({ seed: 'no-datagrams', impair: PRESETS.good, machines: [1, 1], tuning });
			const gone = { latencyMs: 40, jitterMs: 10, lossPct: 100, reorderPct: 0, dupPct: 0 };
			impairer.setLink('m0', 'm1', gone);
			impairer.setLink('m1', 'm0', gone);
			lab.run(10_000);
			expect(undisturbed(lab.report()).verifiedThrough).toBeGreaterThan(400);
			lab.dispose();
		}
	});

	it('rides out a half-second outage on the packets already owed, with no hard jump', () => {
		const { lab } = world({ seed: 'outage', impair: PRESETS.good, machines: [1, 1], tuning: ROLLBACK });
		lab.run(3000);
		lab.cut('m0', 'm1');
		lab.run(500);
		lab.heal('m0', 'm1');
		lab.run(5000);
		const report = undisturbed(lab.report());
		expect(report.verifiedThrough).toBeGreaterThan(450);
		lab.dispose();
	});

	it.each([LOCKSTEP, ROLLBACK])('a three-second outage costs the wait and nothing else (%o)', (tuning) => {
		const { lab } = world({ seed: 'long-outage', impair: PRESETS.good, machines: [1, 1], tuning });
		lab.run(3000);
		lab.cut('m0', 'm1');
		lab.run(3000);
		lab.heal('m0', 'm1');
		lab.run(8000);
		expect(undisturbed(lab.report()).verifiedThrough).toBeGreaterThan(600);
		lab.dispose();
	});

	it.each([
		{ machines: [1, 1], tuning: LOCKSTEP },
		{ machines: [1, 1], tuning: ROLLBACK },
		{ machines: [1, 1, 1], tuning: ROLLBACK },
		{ machines: [1, 1], tuning: undefined },
	])('waits out a nine-second outage and goes on from the same frame: $machines, $tuning', ({ machines, tuning }) => {
		const { lab } = world({ seed: 'outage', impair: PRESETS.good, machines, tuning, peerTimeoutMs: 20_000 });
		lab.run(12_000);
		const before = lab.machine('m1').session.inputDelay;
		const others = lab.peerIds.filter((id) => id !== 'm1');
		for (const id of others) lab.cut(id, 'm1');
		lab.run(1500);
		expect(lab.machine('m0').connections).toEqual([]);
		lab.run(1000);
		expect(lab.machine('m0').connections).toEqual(['interrupted m1']);
		expect(lab.machine('m0').session.peerStats('m1')).toMatchObject({ interrupted: true, timeoutMs: 20_000 });
		lab.run(6500);
		for (const id of others) lab.heal(id, 'm1');
		lab.run(12_000);
		const report = undisturbed(lab.report());
		expect(report.verifiedThrough).toBeGreaterThan(1250);
		for (const id of others) expect(lab.machine(id).connections).toEqual(['interrupted m1', 'resumed m1']);
		expect(lab.machine('m1').connections.toSorted()).toEqual(
			[...others.map((id) => `interrupted ${id}`), ...others.map((id) => `resumed ${id}`)].toSorted()
		);
		expect(lab.machine('m0').session.peerStats('m1')!.pingMs).toBeLessThan(200);
		expect(lab.machine('m1').session.inputDelay).toBeLessThanOrEqual(before + 1);
		lab.dispose();
	});

	it('carries eight seats on four machines with a CPU seat, on a mesh and through a relay', () => {
		for (const topology of ['mesh', 'relay'] as const) {
			const { lab } = world({
				seed: `party-${topology}`,
				impair: PRESETS.bad,
				machines: [2, 2, 2, 1],
				cpuSeats: 1,
				tuning: DEEP,
				topology,
			});
			lab.run(20_000);
			const report = undisturbed(lab.report());
			expect(report.verifiedThrough).toBeGreaterThan(1000);
			// The datagram budget is a hard limit, not a target.
			for (const machine of report.machines) expect(machine.largestPacket).toBeLessThanOrEqual(1200);
			lab.dispose();
		}
	});
});

describe('a match over a reliable-only transport', () => {
	it('sends every row even when one tick runs several frames', () => {
		const { lab } = world({
			seed: 'ws',
			impair: PRESETS.bad,
			machines: [1, 1],
			tuning: ROLLBACK,
			unreliable: false,
		});
		lab.run(20_000);
		expect(undisturbed(lab.report()).verifiedThrough).toBeGreaterThan(400);
		lab.dispose();
	});
});

describe('tuning that moves mid-match', () => {
	it('arms prediction, disarms it and arms it deeper, with no jump and no lost input', () => {
		const { lab } = world({ seed: 'arm', impair: PRESETS.good, machines: [1, 1], tuning: LOCKSTEP });
		lab.run(3000);
		lab.host.session.setTuning(ROLLBACK);
		lab.run(5000);
		lab.host.session.setTuning(LOCKSTEP);
		lab.run(5000);
		lab.host.session.setTuning({ inputDelay: 1, rollbackFrames: 8 });
		lab.run(5000);
		const report = undisturbed(lab.report());
		expect(report.machines.map((machine) => machine.tuning)).toEqual([
			{ inputDelay: 1, rollbackFrames: 8 },
			{ inputDelay: 1, rollbackFrames: 8 },
		]);
		expect(report.verifiedThrough).toBeGreaterThan(1000);
		lab.dispose();
	});

	// On a link slower than the budget the tip sits a full budget ahead of the confirmed frontier,
	// so taking the budget away leaves confirmed rows further back than the new numbers describe.
	it('takes the prediction budget away while the tip is running on it', () => {
		const { lab } = world({ seed: 'disarm', impair: PRESETS.bad, machines: [1, 1], tuning: ROLLBACK });
		lab.run(4000);
		lab.host.session.setTuning({ inputDelay: 3, rollbackFrames: 0 });
		lab.run(8000);
		const report = undisturbed(lab.report());
		expect(report.machines.map((machine) => machine.tuning.rollbackFrames)).toEqual([0, 0]);
		lab.dispose();
	});

	it.each([LOCKSTEP, ROLLBACK])('lengthens and shortens the delay without a row nobody owns (%o)', (tuning) => {
		const { lab } = world({ seed: 'delay', impair: PRESETS.good, machines: [1, 1], tuning });
		lab.run(3000);
		lab.host.session.setTuning({ inputDelay: 8 });
		lab.run(4000);
		lab.host.session.setTuning({ inputDelay: 2 });
		lab.run(4000);
		expect(undisturbed(lab.report()).verifiedThrough).toBeGreaterThan(600);
		lab.dispose();
	});

	it.each(['good', 'bad', 'awful'] as const)(
		'the auto-tuner finds numbers that run a %s link at full speed',
		(preset) => {
			const { lab } = world({
				seed: `auto-${preset}`,
				impair: PRESETS[preset],
				machines: [1, 1],
				tuning: LOCKSTEP,
			});
			lab.host.session.setAutoTuning({ delay: true, rollback: true });
			lab.run(60_000);
			const before = lab.report().machines.map((machine) => machine.frame);
			lab.run(10_000);
			const report = undisturbed(lab.report());
			report.machines.forEach((machine, index) =>
				expect(machine.frame - before[index]!).toBeGreaterThan(600 * 0.97)
			);
			lab.dispose();
		}
	);
});

describe('sharing the wait', () => {
	it('a lockstep host does not ride the edge of what has arrived while its guest holds all the slack', () => {
		const { lab } = world({
			seed: 'edge',
			impair: PRESETS.good,
			machines: [1, 1],
			tuning: { inputDelay: 4, rollbackFrames: 0 },
		});
		lab.run(30_000);
		const [host] = undisturbed(lab.report()).machines;
		expect(host!.stalledTicks).toBeLessThan(host!.frame * 0.1);
		lab.dispose();
	});

	it('under rollback both machines predict, not one of them for both', () => {
		const { lab } = world({ seed: 'share', impair: PRESETS.good, machines: [1, 1], tuning: DEEP });
		lab.run(30_000);
		const [host, guest] = undisturbed(lab.report()).machines;
		expect(guest!.resimulatedFrames).toBeGreaterThan(host!.resimulatedFrames * 0.25);
		lab.dispose();
	});
});

describe('a machine leaving the match', () => {
	it.each([LOCKSTEP, ROLLBACK])(
		'a guest whose socket closes: one ruling, one frame, the rest carry on (%o)',
		(tuning) => {
			const { lab } = world({ seed: 'crash', impair: PRESETS.good, machines: [1, 1, 1], tuning });
			lab.run(3000);
			const before = lab.report().machines[0]!.frame;
			lab.crash('m2', 300);
			lab.run(8000);
			const report = sound(lab.report());
			const survivors = report.machines.filter((machine) => machine.alive);
			expect(survivors.map((machine) => machine.jumps)).toEqual([1, 1]);
			for (const machine of survivors) {
				expect(machine.stuckReports).toBe(0);
				expect(machine.frame).toBeGreaterThan(before + 400);
			}
			expect(report.verifiedThrough).toBeGreaterThan(before + 400);
			lab.dispose();
		}
	);

	it('a guest that says it is leaving is not waited for at all', () => {
		const { lab } = world({ seed: 'leave', impair: PRESETS.bad, machines: [1, 1, 1], tuning: ROLLBACK });
		lab.run(3000);
		lab.leave('m1');
		lab.run(8000);
		const report = sound(lab.report());
		for (const machine of report.machines.filter((survivor) => survivor.alive)) {
			expect(machine.peersLost).toEqual(['m1']);
			expect(machine.stuckReports).toBe(0);
			expect(machine.longestStallMs).toBeLessThan(1000);
		}
		lab.dispose();
	});

	it('a frozen guest is ruled out by the pulse, and the survivors agree from then on', () => {
		const { lab } = world({ seed: 'freeze', impair: PRESETS.good, machines: [1, 1, 1], tuning: ROLLBACK });
		lab.run(3000);
		lab.machine('m2').freeze();
		lab.run(20_000);
		const report = sound(lab.report());
		const [host, guest] = report.machines;
		expect(host!.peersLost).toEqual(['m2']);
		expect(guest!.peersLost).toEqual(['m2']);
		// Twelve seconds of waiting for the ruling, then the match again.
		expect(report.verifiedThrough).toBeGreaterThan(500);
		lab.dispose();
	});

	it('a guest that comes back after it was ruled out is told so', () => {
		const { lab } = world({ seed: 'too-late', impair: PRESETS.good, machines: [1, 1, 1], tuning: ROLLBACK });
		lab.run(3000);
		lab.machine('m2').freeze();
		lab.run(14_000);
		lab.machine('m2').thaw();
		lab.run(500);
		expect(sound(lab.report()).machines.map((machine) => machine.peersLost)).toEqual([['m2'], ['m2'], ['m2']]);
		lab.dispose();
	});

	it('the host vanishing hands the match to the next machine, on one checkpoint', () => {
		const { lab } = world({ seed: 'host-crash', impair: PRESETS.good, machines: [1, 1, 1], tuning: ROLLBACK });
		lab.run(3000);
		lab.crash('m0', 300);
		lab.run(8000);
		const report = sound(lab.report());
		const survivors = report.machines.filter((machine) => machine.alive);
		expect(lab.host.id).toBe('m1');
		expect(survivors.map((machine) => machine.jumps)).toEqual([1, 1]);
		expect(report.verifiedThrough).toBeGreaterThan(550);
		lab.dispose();
	});
});

describe('pausing', () => {
	it('stops every machine on one frame over a bad link, and resumes them together', () => {
		const { lab } = world({ seed: 'pause', impair: PRESETS.bad, machines: [1, 1, 1], tuning: ROLLBACK });
		lab.run(3000);
		const guest = lab.machine('m1');
		guest.session.requestPause(guest.sim!.fullState!.tick);
		lab.run(3000);
		const pauses = lab.machines.map((machine) => machine.session.pause);
		expect(pauses.every((pause) => pause?.ready)).toBe(true);
		expect(new Set(pauses.map((pause) => pause!.syncedAt)).size).toBe(1);
		expect(new Set(lab.machines.map((machine) => machine.sim!.fullState!.tick)).size).toBe(1);

		const pausedAt = guest.sim!.fullState!.tick;
		guest.session.requestResume();
		lab.run(5000);
		const report = sound(lab.report());
		expect(report.machines.map((machine) => machine.jumps)).toEqual([1, 1, 1]);
		expect(report.truthThrough).toBe(report.verifiedThrough);
		expect(report.verifiedThrough).toBeGreaterThan(pausedAt + 150);
		lab.dispose();
	});
});

describe('a machine that only watches', () => {
	it.each([
		{ who: 'a guest', machines: [1, 1, 0], tuning: ROLLBACK },
		{ who: 'a guest, in lockstep', machines: [1, 1, 0], tuning: LOCKSTEP },
		{ who: 'the host', machines: [0, 1, 1], tuning: ROLLBACK },
	])('sees the same match and holds nobody up: $who', ({ machines, tuning }) => {
		const seated = world({ seed: 'watch', impair: PRESETS.bad, machines: [1, 1], tuning });
		seated.lab.run(20_000);
		const alone = seated.lab.report().verifiedThrough;
		seated.lab.dispose();
		const { lab } = world({ seed: 'watch', impair: PRESETS.bad, machines, tuning });
		lab.run(20_000);
		expect(undisturbed(lab.report()).verifiedThrough).toBeGreaterThan(alone * 0.85);
		lab.dispose();
	});

	it('may have a far worse link than the players: the automatic delay is not set by it', () => {
		const { lab, impairer } = world({ seed: 'far', impair: PRESETS.lan, machines: [1, 1, 0] });
		for (const id of ['m0', 'm1']) {
			impairer.setLink(id, 'm2', PRESETS.awful);
			impairer.setLink('m2', id, PRESETS.awful);
		}
		lab.run(20_000);
		const report = sound(lab.report());
		expect(report.machines[0]!.tuning.inputDelay).toBeLessThanOrEqual(3);
		for (const player of report.machines.slice(0, 2)) expect(player.longestStallMs).toBeLessThan(100);
		lab.dispose();
	});

	it('stops and resumes with the players, and may leave without being waited for', () => {
		const { lab } = world({ seed: 'watch-pause', impair: PRESETS.good, machines: [1, 1, 0], tuning: ROLLBACK });
		lab.run(3000);
		const host = lab.machine('m0');
		host.session.requestPause(host.sim!.fullState!.tick);
		lab.run(2000);
		expect(new Set(lab.machines.map((machine) => machine.sim!.fullState!.tick)).size).toBe(1);
		host.session.requestResume();
		lab.run(3000);
		lab.leave('m2');
		lab.run(5000);
		const [first, second] = sound(lab.report()).machines;
		for (const player of [first!, second!]) {
			expect(player.peersLost).toEqual(['m2']);
			expect(player.longestStallMs).toBeLessThan(1000);
		}
		lab.dispose();
	});
});

describe('a watcher that lost time', () => {
	it.each([{ tuning: ROLLBACK }, { tuning: LOCKSTEP }])('catches up with the match: $tuning', ({ tuning }) => {
		const { lab } = world({ seed: 'late', impair: PRESETS.good, machines: [1, 1, 0], tuning });
		lab.run(3000);
		lab.machine('m2').freeze();
		lab.run(6000);
		lab.machine('m2').thaw();
		const behind = () => lab.machine('m0').sim!.fullState!.tick - lab.machine('m2').sim!.fullState!.tick;
		expect(behind()).toBeGreaterThan(300);
		lab.run(6000);
		expect(behind()).toBeLessThan(45);
		undisturbed(lab.report());
		lab.dispose();
	});
});

describe('machines that do not tick alike', () => {
	it('144 Hz, 30 Hz and 60 Hz displays run one 60 Hz match', () => {
		const { lab } = world({
			seed: 'refresh',
			impair: PRESETS.good,
			machines: [1, 1, 1],
			tuning: ROLLBACK,
			specs: [{ tickMs: 1000 / 144 }, { tickMs: 1000 / 30 }, {}],
		});
		lab.run(20_000);
		expect(undisturbed(lab.report()).verifiedThrough).toBeGreaterThan(1150);
		lab.dispose();
	});

	it('a tab throttled to four ticks a second still runs every frame and loses no input', () => {
		const { lab } = world({
			seed: 'throttled',
			impair: PRESETS.good,
			machines: [1, 1],
			tuning: ROLLBACK,
			specs: [{}, { tickMs: 250 }],
		});
		lab.run(20_000);
		expect(undisturbed(lab.report()).verifiedThrough).toBeGreaterThan(1100);
		lab.dispose();
	});

	it('a 400 ms hitch on one machine is absorbed; nobody is jumped', () => {
		const { lab } = world({ seed: 'hitch', impair: PRESETS.good, machines: [1, 1], tuning: ROLLBACK });
		lab.run(3000);
		lab.machine('m1').hitch(400);
		lab.run(5000);
		expect(undisturbed(lab.report()).verifiedThrough).toBeGreaterThan(440);
		lab.dispose();
	});

	it('a machine frozen for three seconds goes on from the frame it fell asleep on', () => {
		const { lab } = world({ seed: 'thaw', impair: PRESETS.good, machines: [1, 1], tuning: ROLLBACK });
		lab.run(3000);
		lab.machine('m1').freeze();
		lab.run(3000);
		lab.machine('m1').thaw();
		lab.run(8000);
		expect(undisturbed(lab.report()).verifiedThrough).toBeGreaterThan(600);
		lab.dispose();
	});
});
