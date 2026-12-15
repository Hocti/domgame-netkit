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
	private readonly timer: ReturnType<typeof setInterval>;
	private readonly offs: (() => void)[];

	constructor(private readonly lobby: Pick<INetLobby, 'room' | 'self' | 'send' | 'on'>) {
		this.offs = [
			lobby.on('message', (m) => this.receive(m)),
			lobby.on('memberLeave', ({ id }) => this.rtt.delete(id)),
		];
		this.timer = setInterval(() => this.ask(), EVERY_MS);
		this.ask();
	}

	/** Milliseconds, or undefined until an answer has come back. */
	of(id: PeerId): number | undefined {
		const ms = this.rtt.get(id);
		return ms === undefined ? undefined : Math.round(ms);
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
		packet.setFloat64(1, performance.now());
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
		const ms = performance.now() - new DataView(data.buffer, data.byteOffset).getFloat64(1);
		if (!(ms >= 0 && ms < 60_000)) return;
		const before = this.rtt.get(from);
		this.rtt.set(from, before === undefined ? ms : before + (ms - before) / 3);
	}
}
