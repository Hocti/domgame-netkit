import { ROOM_ID } from './protocol.ts';
import type { RoomId } from './types.ts';

const LINK_KEY = 'room';

/** The page at `pageUrl`, opened on this room. Good for any number of players, while the room is open. */
export function roomLink(pageUrl: string, id: RoomId): string {
	const url = new URL(pageUrl);
	url.search = '';
	url.hash = `${LINK_KEY}=${id}`;
	return url.href;
}

/** The room a {@link roomLink} leads to, or null when the address names none. */
export function roomInLink(link: string): RoomId | null {
	const id = new RegExp(`#${LINK_KEY}=([^&\\s]+)`).exec(link)?.[1] ?? '';
	return ROOM_ID.test(id) ? id : null;
}

/** The room a player's text names: a room link, or the bare code. Null when it is neither. */
export function readRoomCode(text: string): RoomId | null {
	const code = text.trim().toLowerCase();
	return ROOM_ID.test(code) ? code : roomInLink(text);
}
