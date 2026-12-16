# framesync

[![npm version](https://img.shields.io/npm/v/@domgame-netkit/framesync.svg?logo=npm)](https://www.npmjs.com/package/@domgame-netkit/framesync)

Small, transport-agnostic building blocks for deterministic multiplayer frame synchronization.
It does not open sockets, run a simulation, choose a host, or know a game's input type.

The package owns start/loading barriers, pulse/liveness/tuning, pairwise RTT exchange, opaque input
relay envelopes, byte-budgeted redundant input packets, and confirmed checkpoint recovery. A
caller supplies codecs, hashes, roster authority, and reliable/unreliable byte ports.

```ts
import { encodeInputPacket, decodeInputPacket } from '@domgame-netkit/framesync';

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

See `docs/PROTOCOL.md` for wire formats and trust boundaries, `docs/API.md` for the public surface,
and `docs/LIFECYCLE.md` for legal call order.
