import type { Rendezvous, RendezvousAnswer, RendezvousOffer, RendezvousRoomInfo } from '../src/p2p/lobby';

type Listed = {
	info: RendezvousRoomInfo;
	onOffer(offer: RendezvousOffer): Promise<RendezvousAnswer>;
};

/** A rendezvous with no network: one map, shared by every lobby in a test. */
export class FakeRendezvous implements Rendezvous {
	readonly rooms = new Map<string, Listed>();
	private next = 1;

	async list(): Promise<(RendezvousRoomInfo & { id: string })[]> {
		return [...this.rooms].map(([id, r]) => ({ id, ...r.info }));
	}

	async host(
		room: RendezvousRoomInfo,
		handlers: { onOffer(offer: RendezvousOffer): Promise<RendezvousAnswer> }
	): Promise<{ id: string; update(room: RendezvousRoomInfo): void; close(): Promise<void> }> {
		const id = `listed${this.next++}`;
		const listed: Listed = { info: room, onOffer: handlers.onOffer };
		this.rooms.set(id, listed);
		return {
			id,
			update: (info) => {
				listed.info = info;
			},
			close: async () => {
				this.rooms.delete(id);
			},
		};
	}

	async join(id: string, sdp: string, opts: { name?: string; signal?: AbortSignal } = {}): Promise<string> {
		const room = this.rooms.get(id);
		if (!room) throw Object.assign(new Error('that room is no longer open'), { code: 'room_gone' });
		const answer = await room.onOffer({ id: `offer${this.next++}`, name: opts.name ?? '', sdp });
		if (opts.signal?.aborted) throw new Error('aborted');
		if ('refused' in answer) throw Object.assign(new Error(answer.refused), { code: 'refused' });
		return answer.sdp;
	}
}
