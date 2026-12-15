import { expect, it } from 'vitest';
import { readRoomCode, roomInLink, roomLink } from '../src/link.ts';

it('leads to a room by link or bare code, and takes nothing else for one', () => {
	const link = roomLink('https://example.com/play/index.html?x=1#join=abc', 'abcdefg234');
	expect(link).toBe('https://example.com/play/index.html#room=abcdefg234');
	expect(roomInLink(link)).toBe('abcdefg234');
	expect(readRoomCode(`  ${link}\n`)).toBe('abcdefg234');
	expect(readRoomCode(' ABCDEFG234 ')).toBe('abcdefg234');
	for (const text of ['', 'hello', 'abcdefg23', 'https://example.com/#join=abcdefg234', 'https://example.com/#room=nope'])
		expect(readRoomCode(text)).toBeNull();
});
