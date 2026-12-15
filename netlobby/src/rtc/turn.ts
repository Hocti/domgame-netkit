import type { RtcFactory } from './mesh.ts';

/** A TURN relay as a player types it. */
export type TurnServer = { url: string; username: string; credential: string };

/**
 * The entry for `iceServers`, or null when this cannot be one. A bare `host:port` is enough; unless
 * the address names a transport, both are offered, because the networks that need a relay most are
 * the ones that block UDP.
 */
export function turnIceServer(turn: TurnServer): RTCIceServer | null {
	const m = /^(?:(turns?):)?([\w.-]+|\[[0-9a-f:]+\])(:\d{1,5})?(\?transport=(?:udp|tcp))?$/i.exec(turn.url.trim());
	const username = turn.username.trim();
	if (!m || !username || !turn.credential) return null;
	const scheme = (m[1] ?? 'turn').toLowerCase();
	const base = `${scheme}:${m[2]}${m[3] ?? ''}`;
	const urls = m[4]
		? [base + m[4].toLowerCase()]
		: scheme === 'turns'
			? [`${base}?transport=tcp`]
			: [`${base}?transport=udp`, `${base}?transport=tcp`];
	return { urls, username, credential: turn.credential };
}

/** Whether this relay takes these credentials: true once it hands out an address to be reached at. */
export async function probeTurn(
	server: RTCIceServer,
	opts: { timeoutMs?: number; factory?: RtcFactory } = {}
): Promise<boolean> {
	const cfg: RTCConfiguration = { iceServers: [server], iceTransportPolicy: 'relay' };
	const pc = opts.factory ? opts.factory(cfg) : new RTCPeerConnection(cfg);
	try {
		return await new Promise<boolean>((resolve, reject) => {
			setTimeout(() => resolve(false), opts.timeoutMs ?? 10_000);
			pc.onicecandidate = (e) => {
				if (!e.candidate) resolve(false);
				else if (e.candidate.candidate.includes(' typ relay')) resolve(true);
			};
			pc.createDataChannel('probe');
			pc.createOffer()
				.then((offer) => pc.setLocalDescription(offer))
				.catch(reject);
		});
	} finally {
		pc.close();
	}
}
