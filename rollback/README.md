# rollback

[![npm version](https://img.shields.io/npm/v/@domgame-netkit/rollback.svg?logo=npm)](https://www.npmjs.com/package/@domgame-netkit/rollback)

Standalone and dependency-free. It owns prediction, retained input/state history, rewind, and
deterministic resimulation; it does not own a transport, packet codec, room, renderer, or clock.

The classic rollback `advanceFrame()` loop, generic over any
`Simulatable<S, I>`: predict a seat's input when it hasn't arrived yet (repeat its last confirmed
value, by default), keep simulating, and rewind-and-resim whenever a guess is later confirmed or
contradicted. `maxRollbackFrames = 0` degrades to exactly delay-based lockstep — not a special
case, a direct consequence of the stall check never letting an unconfirmed frame through.

```ts
import { RollbackSession, type Simulatable } from '@domgame-netkit/rollback';

const session = new RollbackSession({
	sim, // a Simulatable<S, I> — e.g. a StateGame from modelstategame, no wrapper needed
	seats: 2,
	startFrame: 0,
	idleInput,
	isCpu: (seat) => false,
	maxRollbackFrames: 6,
});

session.setLocalInput(mySeat, frame, input); // this machine's own input
session.receiveRemoteInput(otherSeat, frame, input); // decoded off the wire
const result = session.advance(); // once per rendered frame
```

This package does not import `@domgame-netkit/modelstategame`; `Simulatable<S, I>` matches `StateGame`'s method shapes on
purpose so a game already built on it satisfies this interface structurally, with zero adapter
code. It also never touches a transport: `setLocalInput`/`receiveRemoteInput` are plain calls: how
input actually crosses the network (redundancy, watermarks, the wire format) stays the caller's
job.
