import type { WsLike } from '../hub/conn.ts';

/** A player's connection to this machine's hub, from before it exists until it is gone. */
export type GuestLink = {
	readonly pc: RTCPeerConnection;
	readonly socket: WsLike;
	/** Settles once: the channel opened, or the connection was given up. */
	readonly opened: Promise<void>;
	/** From here on, not being open by the connect timeout means it never will be. */
	expect(): void;
	drop(): void;
};

/** A negotiated channel: both ends create it against this id, so neither waits to be told of it. */
export const LOBBY_CHANNEL: RTCDataChannelInit = { negotiated: true, id: 0, ordered: true };

/** Resolves once the connection has collected its candidates, or has had long enough to. */
export function gathered(pc: RTCPeerConnection, timeoutMs: number): Promise<void> {
	if (pc.iceGatheringState === 'complete') return Promise.resolve();
	return new Promise((resolve) => {
		const done = (): void => {
			clearTimeout(timer);
			pc.onicecandidate = null;
			resolve();
		};
		const timer = setTimeout(done, timeoutMs);
		pc.onicecandidate = (e) => {
			if (!e.candidate) done();
		};
	});
}
