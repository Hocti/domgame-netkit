import { NetError } from '../types.ts';

/**
 * One half of a WebRTC handshake as text a player can paste, link to or show as a QR code: a
 * `P2pLobby` invite (the host's description) or the guest's reply to it.
 *
 * A description is mostly boilerplate, and a QR code of a whole one is too dense for a phone to
 * read. Only what differs between two connections travels; {@link toSdp} writes the rest back.
 */
export type InviteDescription = {
	ufrag: string;
	pwd: string;
	/** SHA-256 of the certificate, as SDP writes it: `AB:CD:…`. */
	fingerprint: string;
	setup: (typeof SETUPS)[number];
	candidates: InviteCandidate[];
};

export type InviteCandidate = { type: (typeof TYPES)[number]; address: string; port: number };

export type Invite = InviteDescription & {
	kind: 'invite';
	/** {@link gameTag} of the game and version it belongs to. */
	game: number;
	room: string;
	hostName: string;
};

export type InviteReply = InviteDescription & {
	kind: 'reply';
	/** The `ufrag` of the invite it answers: which of the host's open invites this belongs to. */
	to: string;
	name: string;
};

const FORMAT = 1;
const KINDS = ['invite', 'reply'] as const;
const SETUPS = ['actpass', 'active', 'passive'] as const;
const TYPES = ['host', 'srflx', 'prflx', 'relay'] as const;
/** ICE's recommended type preferences, in {@link TYPES} order. */
const PREFERENCE = [126, 100, 110, 0];
const ADDRESS = { name: 0, v4: 1, v6: 2, mdns: 3 } as const;
const MAX_CANDIDATES = 12;
const LINK_KEY = 'join';

//text==========================================================================

export function encodeInvite(v: Invite | InviteReply): string {
	const w = new Writer();
	w.u8(FORMAT);
	w.u8(KINDS.indexOf(v.kind));
	if (v.kind === 'invite') {
		w.u32(v.game);
		w.text(v.room);
		w.text(v.hostName);
	} else {
		w.text(v.to);
		w.text(v.name);
	}
	w.text(v.ufrag);
	w.text(v.pwd);
	w.bytes(v.fingerprint.split(':').map((h) => parseInt(h, 16)));
	w.u8(SETUPS.indexOf(v.setup));
	const candidates = v.candidates.slice(0, MAX_CANDIDATES);
	w.u8(candidates.length);
	for (const c of candidates) {
		w.u8(TYPES.indexOf(c.type));
		writeAddress(w, c.address);
		w.u16(c.port);
	}
	const body = w.done();
	const sum = hash(body);
	return toBase64Url([...body, sum & 255, (sum >> 8) & 255]);
}

/** Read what a player pasted: a code, or a whole invite link. Throws `bad_invite`. */
export function decodeInvite(text: string): Invite | InviteReply {
	try {
		const all = fromBase64Url(inviteCodeIn(text));
		const body = all.subarray(0, -2);
		const sum = hash(body);
		if (all.length < 3 || all.at(-2) !== (sum & 255) || all.at(-1) !== ((sum >> 8) & 255))
			throw new Error('checksum');
		const r = new Reader(body);
		if (r.u8() !== FORMAT) throw new Error('format');
		const kind = oneOf(KINDS, r.u8());
		const head =
			kind === 'invite'
				? { kind, game: r.u32(), room: r.text(), hostName: r.text() }
				: { kind, to: r.text(), name: r.text() };
		const ufrag = iceToken(r.text());
		const pwd = iceToken(r.text());
		const fingerprint = [...r.bytes(32)].map((b) => b.toString(16).padStart(2, '0').toUpperCase()).join(':');
		const setup = oneOf(SETUPS, r.u8());
		const candidates = Array.from({ length: r.u8() }, (): InviteCandidate => ({
			type: oneOf(TYPES, r.u8()),
			address: readAddress(r),
			port: r.u16(),
		}));
		return { ...head, ufrag, pwd, fingerprint, setup, candidates };
	} catch {
		throw new NetError('bad_invite', 'that is not a complete invite code');
	}
}

/** The page at `pageUrl`, opened on this invite. The code is in the fragment, so no server sees it. */
export function inviteLink(pageUrl: string, code: string): string {
	const url = new URL(pageUrl);
	url.search = '';
	url.hash = `${LINK_KEY}=${code}`;
	return url.href;
}

/** The code inside an invite link, or null when the address carries none. */
export function inviteInLink(link: string): string | null {
	return new RegExp(`#${LINK_KEY}=([\\w-]+)`).exec(link)?.[1] ?? null;
}

function inviteCodeIn(text: string): string {
	return inviteInLink(text) ?? text.replace(/\s+/g, '');
}

/** A short stand-in for a game's id and version, for telling a foreign invite apart. */
export function gameTag(game: string): number {
	return hash(new TextEncoder().encode(game));
}

//sdp===========================================================================

export function fromSdp(sdp: string): InviteDescription {
	const field = (name: string): string => new RegExp(`^a=${name}:(.+)$`, 'm').exec(sdp)?.[1]?.trim() ?? '';
	const fingerprint = /^sha-256 ((?:[0-9A-F]{2}:){31}[0-9A-F]{2})$/i.exec(field('fingerprint'))?.[1];
	const setup = SETUPS.find((s) => s === field('setup'));
	if (!fingerprint || !setup)
		throw new NetError('unsupported', 'this browser describes its connection in an unknown way');
	const candidates: InviteCandidate[] = [];
	for (const m of sdp.matchAll(/^a=candidate:\S+ 1 udp \d+ (\S+) (\d+) typ (\S+)/gim)) {
		const type = TYPES.find((t) => t === m[3]);
		if (!type || candidates.some((c) => c.address === m[1] && c.port === Number(m[2]))) continue;
		candidates.push({ type, address: m[1]!, port: Number(m[2]) });
	}
	// The ones most likely to matter between two homes first, should there be too many to carry.
	candidates.sort((a, b) => Number(a.type === 'host') - Number(b.type === 'host'));
	return { ufrag: field('ice-ufrag'), pwd: field('ice-pwd'), fingerprint, setup, candidates };
}

export function toSdp(d: InviteDescription): string {
	const lines = [
		'v=0',
		'o=- 1 2 IN IP4 127.0.0.1',
		's=-',
		't=0 0',
		'a=group:BUNDLE 0',
		'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
		'c=IN IP4 0.0.0.0',
		`a=ice-ufrag:${d.ufrag}`,
		`a=ice-pwd:${d.pwd}`,
		`a=fingerprint:sha-256 ${d.fingerprint}`,
		`a=setup:${d.setup}`,
		'a=mid:0',
		'a=sctp-port:5000',
		'a=max-message-size:262144',
		...candidateLines(d).map((c) => `a=${c}`),
	];
	return `${lines.join('\r\n')}\r\n`;
}

/**
 * Each candidate as `RTCPeerConnection.addIceCandidate` takes it. A browser ignores one it already
 * knows; another `round` gives the same address a foundation it has not seen.
 */
export function candidateLines(d: InviteDescription, round = 0): string[] {
	return d.candidates.map((c, i) => {
		const priority = PREFERENCE[TYPES.indexOf(c.type)]! * 2 ** 24 + (65535 - i) * 256 + 255;
		const related = c.type === 'host' ? '' : ' raddr 0.0.0.0 rport 0';
		return `candidate:${round * MAX_CANDIDATES + i + 1} 1 udp ${priority} ${c.address} ${c.port} typ ${c.type}${related}`;
	});
}

//bytes=========================================================================

class Writer {
	private readonly out: number[] = [];
	u8(v: number): void {
		this.out.push(v & 255);
	}
	u16(v: number): void {
		this.out.push((v >> 8) & 255, v & 255);
	}
	u32(v: number): void {
		this.u16(v >>> 16);
		this.u16(v & 0xffff);
	}
	bytes(v: ArrayLike<number>): void {
		this.out.push(...Array.from(v));
	}
	text(s: string): void {
		let bytes = new TextEncoder().encode(s);
		while (bytes.length > 255) bytes = new TextEncoder().encode((s = [...s].slice(0, -1).join('')));
		this.u8(bytes.length);
		this.bytes(bytes);
	}
	done(): Uint8Array {
		return Uint8Array.from(this.out);
	}
}

class Reader {
	private at = 0;
	private readonly from: Uint8Array;
	constructor(from: Uint8Array) {
		this.from = from;
	}
	bytes(n: number): Uint8Array {
		if (this.at + n > this.from.length) throw new Error('short');
		return this.from.subarray(this.at, (this.at += n));
	}
	u8(): number {
		return this.bytes(1)[0]!;
	}
	u16(): number {
		return this.u8() * 256 + this.u8();
	}
	u32(): number {
		return this.u16() * 65536 + this.u16();
	}
	text(): string {
		return new TextDecoder('utf-8', { fatal: true }).decode(this.bytes(this.u8()));
	}
}

const MDNS = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.local$/i;

function writeAddress(w: Writer, address: string): void {
	const uuid = MDNS.exec(address)?.[1];
	if (uuid) {
		w.u8(ADDRESS.mdns);
		w.bytes(hexBytes(uuid.replaceAll('-', '')));
	} else if (/^\d+(\.\d+){3}$/.test(address)) {
		w.u8(ADDRESS.v4);
		w.bytes(address.split('.').map(Number));
	} else if (/^[0-9a-f:]+$/i.test(address)) {
		w.u8(ADDRESS.v6);
		const [head = '', tail] = address.split('::');
		const left = head ? head.split(':') : [];
		const right = tail ? tail.split(':') : [];
		const groups = [...left, ...Array<string>(8 - left.length - right.length).fill('0'), ...right];
		for (const g of groups) w.u16(parseInt(g, 16));
	} else {
		w.u8(ADDRESS.name);
		w.text(address);
	}
}

function readAddress(r: Reader): string {
	switch (r.u8()) {
		case ADDRESS.mdns: {
			const h = [...r.bytes(16)].map((b) => b.toString(16).padStart(2, '0')).join('');
			return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}.local`;
		}
		case ADDRESS.v4:
			return [...r.bytes(4)].join('.');
		case ADDRESS.v6:
			return Array.from({ length: 8 }, () => r.u16().toString(16)).join(':');
		case ADDRESS.name: {
			const name = r.text();
			if (!/^[\w.-]+$/.test(name)) throw new Error('address');
			return name;
		}
		default:
			throw new Error('address');
	}
}

/** ICE credentials are written into an SDP line, so nothing that could end the line gets through. */
function iceToken(s: string): string {
	if (!/^[A-Za-z0-9+/=_-]{4,256}$/.test(s)) throw new Error('ice');
	return s;
}

function oneOf<T>(list: readonly T[], i: number): T {
	const v = list[i];
	if (v === undefined) throw new Error('range');
	return v;
}

function hexBytes(hex: string): number[] {
	return Array.from({ length: hex.length / 2 }, (_, i) => parseInt(hex.slice(i * 2, i * 2 + 2), 16));
}

/** FNV-1a. */
function hash(bytes: Uint8Array): number {
	let h = 0x811c9dc5;
	for (const b of bytes) h = Math.imul(h ^ b, 0x01000193) >>> 0;
	return h;
}

function toBase64Url(bytes: readonly number[]): string {
	return btoa(String.fromCharCode(...bytes))
		.replaceAll('+', '-')
		.replaceAll('/', '_')
		.replace(/=+$/, '');
}

function fromBase64Url(s: string): Uint8Array {
	return Uint8Array.from(atob(s.replaceAll('-', '+').replaceAll('_', '/')), (c) => c.charCodeAt(0));
}
