import { describe, expect, it } from 'vitest';
import { wsAccept } from '../server/wsframe';
import { Ch, decodeData, encodeData } from '../src/index';

describe('websocket handshake', () => {
	it('matches the RFC 6455 test vector', () => {
		// This exact assertion caught a one-character typo in the magic GUID. The failure mode is
		// nasty: a wrong GUID still yields a plausible base64 string, the server still thinks it
		// upgraded, and the client just fails with no message. A known-good vector is the only
		// cheap way to notice.
		expect(wsAccept('dGhlIHNhbXBsZSBub25jZQ==')).toBe('s3pPLMBiTxaQ9kYGzzhZRbK+xOo=');
	});

	it('is stable for other keys', () => {
		expect(wsAccept('x3JJHMbDL1EzLkh9GBhXDw==')).toBe('HSmrc0sMlYUkAGmm5OPpG2HaGWk=');
	});
});

describe('data frame codec', () => {
	it('round-trips a payload with its addressing', () => {
		const payload = new Uint8Array([0, 255, 0x81, 0x7e, 127, 42]);
		const d = decodeData(encodeData('p7', Ch.input, 'unreliable', payload));
		expect(d).toEqual({ peer: 'p7', ch: Ch.input, mode: 'unreliable', payload });
	});

	it('carries the broadcast target as a plain id', () => {
		const d = decodeData(encodeData('all', Ch.control, 'reliable', new Uint8Array([1])));
		expect(d).toMatchObject({ peer: 'all', ch: Ch.control, mode: 'reliable' });
	});

	it('copies the payload out of the receive buffer', () => {
		const frame = encodeData('p1', Ch.input, 'unreliable', new Uint8Array([9]));
		const d = decodeData(frame)!;
		frame.fill(0); // the socket's buffer gets reused underneath us
		expect([...d.payload]).toEqual([9]);
	});

	it('rejects a truncated or foreign frame instead of guessing', () => {
		expect(decodeData(new Uint8Array([0x01, 0, 0]))).toBeNull();
		expect(decodeData(new Uint8Array([0x99, 0, 0, 0]))).toBeNull();
	});
});
