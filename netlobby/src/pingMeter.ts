import { Ch, type INetLobby, type NetMessage, type PeerId } from './types';

const EVERY_MS = 2000;
const ASK = 0;
const ANSWER = 1;

/**
 * Round trips between the members of a room, for a roster to show while no match is measuring its
 * own. Every member runs one: a member without it never answers and has no ping.
 */
export class PingMeter {
	private readonly rtt = new Map<PeerId, number>();
	private readonly probes = new Map<PeerId, { sent: number; ms?: number }[]>();
	private readonly timer: ReturnType<typeof setInterval>;
	private readonly offs: (() => void)[];

	constructor(private readonly lobby: Pick<INetLobby, 'room' | 'self' | 'send' | 'on'>) {
		this.offs = [
			lobby.on('message', (m) => this.receive(m)),
			lobby.on('memberLeave', ({ id }) => {
				this.rtt.delete(id);
				this.probes.delete(id);
			}),
		];
		this.timer = setInterval(() => this.ask(), EVERY_MS);
		this.ask();
	}

	/** Milliseconds, or undefined until an answer has come back. */
	of(id: PeerId): number | undefined {
		const ms = this.rtt.get(id);
		return ms === undefined ? undefined : Math.round(ms);
	}

	/** Variation between consecutive RTTs and the fraction of unanswered round-trip probes. */
	quality(id: PeerId): { jitterMs?: number; lossPercent?: number } {
		const now = performance.now();
		const window = (this.probes.get(id) ?? []).filter((p) => p.ms !== undefined || now - p.sent >= EVERY_MS);
		const times = window.flatMap((p) => (p.ms === undefined ? [] : [p.ms]));
		const deltas = times.slice(1).map((ms, i) => Math.abs(ms - times[i]!));
		return {
			jitterMs: deltas.length ? Math.round(deltas.reduce((sum, d) => sum + d, 0) / deltas.length) : undefined,
			lossPercent:
				window.length >= 4 ? Math.round((100 * (window.length - times.length)) / window.length) : undefined,
		};
	}

	dispose(): void {
		clearInterval(this.timer);
		for (const off of this.offs.splice(0)) off();
	}

	private ask(): void {
		const { room, self } = this.lobby;
		if (!room || !self || room.members.length < 2) return;
		const packet = new DataView(new ArrayBuffer(9));
		packet.setUint8(0, ASK);
		const sent = performance.now();
		packet.setFloat64(1, sent);
		for (const member of room.members) {
			if (member.id === self.id) continue;
			const window = this.probes.get(member.id) ?? [];
			window.push({ sent });
			if (window.length > 16) window.shift();
			this.probes.set(member.id, window);
		}
		this.lobby.send('all', Ch.ping, new Uint8Array(packet.buffer), 'unreliable');
	}

	private receive({ from, ch, data }: NetMessage): void {
		if (ch !== Ch.ping || data.byteLength !== 9 || !this.lobby.room) return;
		if (data[0] === ASK) {
			const answer = data.slice();
			answer[0] = ANSWER;
			this.lobby.send(from, Ch.ping, answer, 'unreliable');
			return;
		}
		if (data[0] !== ANSWER) return;
		const sent = new DataView(data.buffer, data.byteOffset).getFloat64(1);
		const probe = this.probes.get(from)?.find((p) => p.sent === sent);
		if (!probe || probe.ms !== undefined) return;
		const ms = performance.now() - sent;
		if (!(ms >= 0 && ms < 60_000)) return;
		probe.ms = ms;
		const before = this.rtt.get(from);
		this.rtt.set(from, before === undefined ? ms : before + (ms - before) / 3);
	}
}
