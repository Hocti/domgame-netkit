import { SignalError, type Answer, type Offer, type RoomInfo, type SignalPolicy, type SignalRoom } from './types.ts';

export const PROTOCOL_VERSION = 1;

export const ROUTES = {
	rooms: '/api/rooms',
	host: '/api/host',
	drop: '/api/drop',
	join: '/api/join',
	turn: '/api/turn',
	answer: '/api/answer',
	health: '/api/health',
	player: '/api/player',
} as const;

export type RoomsRes = { v: number; now: number; rooms: SignalRoom[] };

/**
 * One call is announce, heartbeat and mailbox collection at once. `room` is sent when the room
 * changed and on every heartbeat; a call without it only collects offers. Omit `secret` to open a
 * new room: the reply carries the one to keep. A room can reuse its ID with a persistent key.
 */
export type HostReq = { game: string; secret?: string; room?: RoomInfo; fixedRoomKey?: string };
export type HostRes = { v: number; id: string; secret: string; policy: SignalPolicy; offers: Offer[] };

export type DropReq = { game: string; secret: string };
export type JoinReq = { game: string; id: string; name: string; sdp: string; password?: string };
export type JoinRes = { v: number; offer: string; policy: SignalPolicy };
export type TurnReq = { game: string; id: string } & ({ secret: string } | { password?: string });
export type TurnRes = { iceServers: RTCIceServer[]; ttl: number };
export type AnswerReq = { game: string; secret: string; offer: string; answer: Answer };
/** `answer` is null until the host has replied. It can be read again for a short while. */
export type AnswerRes = { v: number; answer: Answer | null };
export type HealthRes = { ok: boolean; v: number; now: number; store: 'memory' | 'shared' };
export type ErrorRes = { error: { code: string; message: string } };

export const LIMITS = {
	game: 64,
	name: 64,
	/** A complete description with every candidate gathered is 2–6 KB. */
	sdp: 16 * 1024,
	password: 256,
	dataKeys: 32,
	dataKey: 64,
	dataValue: 512,
	maxPlayers: 64,
	refused: 64,
} as const;

const SECRET = /^[A-Za-z0-9_-]{22,64}$/;
export const ROOM_ID = /^[a-z2-7]{10}$/;
const OFFER_ID = /^[A-Za-z0-9_-]{8,32}$/;

function record(v: unknown): Record<string, unknown> {
	if (typeof v !== 'object' || v === null || Array.isArray(v)) throw bad('body must be an object');
	return v as Record<string, unknown>;
}

function bad(message: string): SignalError {
	return new SignalError('bad_request', message, 400);
}

function text(v: unknown, field: string, max: number, allowEmpty = false): string {
	if (typeof v !== 'string') throw bad(`${field} must be a string`);
	const s = v.trim();
	if (!s && !allowEmpty) throw bad(`${field} is required`);
	if (s.length > max) throw bad(`${field} may not exceed ${max} characters`);
	return s;
}

function count(v: unknown, field: string, min: number): number {
	if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > LIMITS.maxPlayers)
		throw bad(`${field} must be a whole number from ${min} to ${LIMITS.maxPlayers}`);
	return v;
}

export function parseGame(v: unknown): string {
	return text(v, 'game', LIMITS.game);
}

export function parseRoomId(v: unknown): string {
	if (typeof v !== 'string' || !ROOM_ID.test(v)) throw bad('id is not a room id');
	return v;
}

export function parseOfferId(v: unknown): string {
	if (typeof v !== 'string' || !OFFER_ID.test(v)) throw bad('offer is not an offer id');
	return v;
}

function parseSecret(v: unknown): string {
	if (typeof v !== 'string' || !(SECRET.test(v) || /^[a-z2-7]{10}\.[A-Za-z0-9_-]{32}$/.test(v)))
		throw bad('secret is not a room secret');
	return v;
}

function parseFixedRoomKey(value: unknown): string {
	if (typeof value !== 'string' || !SECRET.test(value)) throw bad('invalid fixed room key');
	return value;
}

function parseSdp(v: unknown): string {
	if (typeof v !== 'string' || !v) throw bad('sdp is required');
	if (v.length > LIMITS.sdp) throw new SignalError('too_large', `sdp may not exceed ${LIMITS.sdp} characters`, 413);
	return v;
}

function parsePassword(v: unknown): string | undefined {
	if (v === undefined || v === '') return undefined;
	if (typeof v !== 'string' || v.length > LIMITS.password)
		throw bad(`password must be a string of at most ${LIMITS.password} characters`);
	return v;
}

export function parseRoomInfo(v: unknown): RoomInfo {
	const o = record(v);
	const maxPlayers = count(o.maxPlayers, 'maxPlayers', 1);
	const players = count(o.players, 'players', 0);
	const password = parsePassword(o.password);
	const data: Record<string, string> = {};
	if (o.data !== undefined) {
		const entries = Object.entries(record(o.data));
		if (entries.length > LIMITS.dataKeys) throw bad(`data may not hold more than ${LIMITS.dataKeys} keys`);
		for (const [k, val] of entries) {
			if (k.length > LIMITS.dataKey || typeof val !== 'string' || val.length > LIMITS.dataValue)
				throw bad(`data.${k.slice(0, 20)} is not a short string`);
			data[k] = val;
		}
	}
	return {
		name: text(o.name, 'name', LIMITS.name),
		hostName: text(o.hostName, 'hostName', LIMITS.name, true),
		players: Math.min(players, maxPlayers),
		maxPlayers,
		joinable: o.joinable !== false,
		locked: o.locked === true || password !== undefined,
		password,
		private: o.private === true,
		data,
	};
}

export function parseHost(v: unknown): HostReq {
	const o = record(v);
	return {
		game: parseGame(o.game),
		secret: o.secret === undefined ? undefined : parseSecret(o.secret),
		fixedRoomKey: o.fixedRoomKey === undefined ? undefined : parseFixedRoomKey(o.fixedRoomKey),
		room: o.room === undefined ? undefined : parseRoomInfo(o.room),
	};
}

export function parseDrop(v: unknown): DropReq {
	const o = record(v);
	return { game: parseGame(o.game), secret: parseSecret(o.secret) };
}

export function parseJoin(v: unknown): JoinReq {
	const o = record(v);
	return {
		game: parseGame(o.game),
		id: parseRoomId(o.id),
		name: text(o.name ?? '', 'name', LIMITS.name, true),
		sdp: parseSdp(o.sdp),
		password: parsePassword(o.password),
	};
}

export function parseTurn(v: unknown): TurnReq {
	const o = record(v);
	const room = { game: parseGame(o.game), id: parseRoomId(o.id) };
	return o.secret === undefined
		? { ...room, password: parsePassword(o.password) }
		: { ...room, secret: parseSecret(o.secret) };
}

export function parseAnswer(v: unknown): AnswerReq {
	const o = record(v);
	const a = record(o.answer);
	const answer: Answer =
		typeof a.refused === 'string' ? { refused: a.refused.slice(0, LIMITS.refused) } : { sdp: parseSdp(a.sdp) };
	return { game: parseGame(o.game), secret: parseSecret(o.secret), offer: parseOfferId(o.offer), answer };
}
