import type { Rendezvous, RendezvousHandlers, RendezvousHosting, RendezvousRoomInfo } from '../src/p2p/lobby';
import type { RoomListing } from '../src/ws/protocol';

type Listed = RendezvousHandlers & { info: RendezvousRoomInfo };

/** A rendezvous with no network: one map, shared by every lobby in a test. */
export class FakeRendezvous implements Rendezvous {
	readonly rooms = new Map<string, Listed>();
	/** Every time a host asked for offers to be collected quickly. */
	watched = 0;
	/** While set, nothing gets through. */
	down = false;
	private next = 1;

	async list(): Promise<(RendezvousRoomInfo & { id: string })[]> {
		return [...this.rooms]
			.filter(([, r]) => !r.info.private)
			.map(
				([
					id,
					{
						info: { password: _password, ...info },
					},
				]) => ({ id, ...info })
			);
	}

	async host(room: RendezvousRoomInfo, handlers: RendezvousHandlers): Promise<RendezvousHosting> {
		return this.lookAfter(`listed${this.next++}`, { info: room, ...handlers });
	}

	adopt(listing: RoomListing, room: RendezvousRoomInfo, handlers: RendezvousHandlers): RendezvousHosting {
		if (listing.secret !== `secret-${listing.id}`) throw new Error('not the owner of that listing');
		return this.lookAfter(listing.id, { info: room, ...handlers });
	}

	private lookAfter(id: string, listed: Listed): RendezvousHosting {
		this.rooms.set(id, listed);
		let released = false;
		return {
			id,
			update: (info) => {
				if (!released) listed.info = info;
			},
			close: async () => {
				if (!released) this.rooms.delete(id);
			},
			release: () => {
				released = true;
				return { id, secret: `secret-${id}` };
			},
			watch: () => void this.watched++,
		};
	}

	async join(
		id: string,
		sdp: string,
		opts: { name?: string; password?: string; signal?: AbortSignal } = {}
	): Promise<string> {
		if (this.down) throw Object.assign(new Error('fetch failed'), { code: 'network' });
		const room = this.rooms.get(id);
		if (!room) throw Object.assign(new Error('that room is no longer open'), { code: 'room_gone' });
		if (room.info.password && room.info.password !== opts.password)
			throw room.info.joinable
				? Object.assign(new Error('not the password'), { code: 'wrong_password' })
				: Object.assign(new Error('room_locked'), { code: 'refused' });
		const answer = await room.onOffer({ id: `offer${this.next++}`, name: opts.name ?? '', sdp });
		if (opts.signal?.aborted) throw new Error('aborted');
		if ('refused' in answer) throw Object.assign(new Error(answer.refused), { code: 'refused' });
		return answer.sdp;
	}
}
