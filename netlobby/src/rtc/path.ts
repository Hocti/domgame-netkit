/** How two machines reach each other right now. */
export type PeerPath = {
	/** `direct`: a fast lane of their own. `host`: through the room's host, or with it. */
	via: 'direct' | 'host';
	/** The connection goes through a TURN relay. */
	relayed: boolean;
	/** The browser's own measurement of this one connection. */
	rttMs?: number;
};

/** Read from the candidate pair ICE settled on. Null while it has not settled on one. */
export async function pathOf(pc: RTCPeerConnection, via: PeerPath['via']): Promise<PeerPath | null> {
	const stats = await pc.getStats();
	const byId = new Map<string, Record<string, unknown>>();
	stats.forEach((s: { id: string }) => byId.set(s.id, s as unknown as Record<string, unknown>));
	const all = [...byId.values()];
	const chosen = all.find((s) => s.type === 'transport')?.selectedCandidatePairId;
	const pair =
		byId.get(String(chosen)) ??
		all.find((s) => s.type === 'candidate-pair' && s.nominated === true && s.state === 'succeeded');
	if (!pair) return null;
	const relayed = [pair.localCandidateId, pair.remoteCandidateId].some(
		(id) => byId.get(String(id))?.candidateType === 'relay'
	);
	const rtt = pair.currentRoundTripTime;
	return { via, relayed, ...(typeof rtt === 'number' ? { rttMs: Math.round(rtt * 1000) } : {}) };
}
