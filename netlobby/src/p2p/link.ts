import type { WsLike } from '../hub/conn.ts';
import type { PathReport } from '../types.ts';
import type { Line } from './line.ts';

/** A player's connection to this machine's hub, from before it exists until it is gone. */
export type GuestLink = {
	readonly pc: RTCPeerConnection;
	readonly line: Line;
	readonly socket: WsLike;
	/** Settles once: the channel opened, or the connection was given up. */
	readonly opened: Promise<void>;
	/** From here on, not being open by the connect timeout means it never will be. */
	expect(): void;
	drop(why?: 'timeout'): void;
};

/** A negotiated channel: both ends create it against this id, so neither waits to be told of it. */
export const LOBBY_CHANNEL: RTCDataChannelInit = { negotiated: true, id: 0, ordered: true };

/** Once the best kind of candidate is in, how long to wait for a few more like it. */
const SETTLE_MS = 200;

/**
 * Resolves once the connection has collected its candidates, or has had long enough to. With
 * `soon` it stops shortly after the first candidate of the best kind its servers can give: the
 * rest only repeat it for other interfaces and transports, and one dead STUN server would
 * otherwise cost every connection the whole timeout.
 */
export function gathered(pc: RTCPeerConnection, timeoutMs: number, soon = false): Promise<void> {
	if (pc.iceGatheringState === 'complete') return Promise.resolve();
	const best = soon ? bestKind(pc.getConfiguration().iceServers ?? []) : null;
	return new Promise((resolve) => {
		const done = (): void => {
			clearTimeout(timer);
			clearTimeout(settling);
			pc.onicecandidate = null;
			resolve();
		};
		const timer = setTimeout(done, timeoutMs);
		let settling: ReturnType<typeof setTimeout> | undefined;
		pc.onicecandidate = (e) => {
			if (!e.candidate) done();
			else if (best && settling === undefined && e.candidate.candidate.includes(` typ ${best}`))
				settling = setTimeout(done, SETTLE_MS);
		};
	});
}

function bestKind(servers: readonly RTCIceServer[]): 'relay' | 'srflx' | null {
	const urls = servers.flatMap((s) => s.urls);
	if (urls.some((u) => /^turns?:/i.test(u))) return 'relay';
	return urls.length ? 'srflx' : null;
}

/** What each side had to offer, for telling a player why two machines could not meet. */
export function pathReport(pc: RTCPeerConnection, iceServers: readonly RTCIceServer[]): PathReport {
	return {
		turn: bestKind(iceServers) === 'relay',
		local: kinds(pc.localDescription?.sdp),
		remote: kinds(pc.remoteDescription?.sdp),
	};
}

function kinds(sdp = ''): PathReport['local'] {
	const found = new Set([...sdp.matchAll(/^a=candidate:.* typ (host|srflx|relay)/gm)].map((m) => m[1]));
	return (['host', 'srflx', 'relay'] as const).filter((k) => found.has(k));
}
