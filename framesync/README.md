# framesync

Small, transport-agnostic building blocks for deterministic multiplayer frame synchronization.
It does not open sockets, run a simulation, choose a host, or know a game's input type.

The first extracted surface is the redundant input packet used by both delay lockstep and
rollback: a caller supplies a fixed-width codec for one input, and `framesync` packs recent frames
under a caller-provided datagram byte limit.

```ts
import { encodeInputPacket, decodeInputPacket } from 'framesync';

type Input = { buttons: number };
const codec = {
	bytes: 1,
	encode(input: Input, out: Uint8Array, offset: number) {
		out[offset] = input.buttons;
	},
	decode(data: Uint8Array, offset: number) {
		return { buttons: data[offset]! };
	},
};

const packet = encodeInputPacket({
	headFrame: 10,
	slots: [0],
	frames: [[{ buttons: 1 }], [{ buttons: 0 }]],
	codec,
});
const decoded = decodeInputPacket(packet, { codec, maxSlots: 4 });
```

`decodeInputPacket` returns `undefined` for malformed bytes. Roster ownership is deliberately a
caller concern: the packet codec validates slot indices and duplicates, then the session maps
those slots against its current authoritative roster.
