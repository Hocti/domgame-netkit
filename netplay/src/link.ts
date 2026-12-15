// The match's one port onto a transport: bytes, to and from named peers.
//
// Everything else a game does over the network — rooms, members, room data — is lobby state and
// belongs to whatever lobby library the game uses. This is the opposite kind of traffic: sixty
// packets a second, fire-and-forget, and no screen may touch it. A transport adapter implements
// this one type and the match layer never learns what a lobby is.

/**
 * The transport port a {@link MatchSession} speaks through.
 *
 * `null` where a game would ask for one (single player, a couch match) means there is nobody on
 * the other end: the match runs unsynchronised because there is nobody to synchronise with.
 */
export type MatchLink = {
	/** This machine's peer id — the same string the lobby uses for this member. */
	selfId: string;
	/** Whether the transport can really send a datagram. False on plain WebSocket: see `send`. */
	unreliableOk: boolean;
	/** Hard cap on one unreliable packet, checked against the mode *asked for*. */
	maxUnreliableBytes: number;
	/** Mesh enables one designated peer to gossip each origin's packet; relay disables the detour. */
	topology?: 'mesh' | 'relay';
	/**
	 * Fire-and-forget, exactly as the transport's own `send` is: nothing to await on the hot path.
	 *
	 * `reliable: false` is a request, not a promise — a transport without datagrams (a dev server,
	 * any plain WebSocket) sends it reliably instead. That is why per-frame input is redundant
	 * rather than retransmitted: on the transports that *do* drop it, the next packet already
	 * carries it again; on the ones that do not, nothing is lost by asking.
	 */
	send(to: 'all' | string, ch: number, data: Uint8Array, reliable: boolean): void;
	onMessage(cb: (from: string, ch: number, data: Uint8Array) => void): () => void;
};

/**
 * The channel numbers the match protocol uses on a {@link MatchLink}.
 *
 * Input is not control: input is unreliable, redundant and never retransmitted; control is the
 * reliable handshake/pulse/pause channel; bulk carries whole checkpoints. A game that adds a
 * side channel of its own (a dev probe, voice) must pick a number outside these three.
 */
export const MatchChannel = {
	input: 0,
	control: 1,
	bulk: 2,
} as const;
