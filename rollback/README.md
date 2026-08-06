# rollback

Workspace-only, **no dependencies** — not published, not a git repo of its own yet (see
`docs/NEXT_STEPS.md`'s locked decisions: it gets one once its API settles, not before).

The `advanceFrame()` algorithm from `docs/netplay-rollback-plan.html` §8, generic over any
`Simulatable<S, I>`: predict a seat's input when it hasn't arrived yet (repeat its last confirmed
value, by default), keep simulating, and rewind-and-resim whenever a guess is later confirmed or
contradicted. `maxRollbackFrames = 0` degrades to exactly delay-based lockstep — not a special
case, a direct consequence of the stall check never letting an unconfirmed frame through.

```ts
import { RollbackSession, type Simulatable } from 'rollback';

const session = new RollbackSession({
	sim, // a Simulatable<S, I> — e.g. a StateGame from packages/modelstategame, no wrapper needed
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

This package never imports `packages/modelstategame` (`libs/` may not depend on `packages/` — see
the repo's own workspace comment) — `Simulatable<S, I>` matches `StateGame`'s method shapes on
purpose so a game already built on it satisfies this interface structurally, with zero adapter
code. It also never touches a transport: `setLocalInput`/`receiveRemoteInput` are plain calls: how
input actually crosses the network (redundancy, watermarks, the wire format) stays the caller's
job — in this monorepo, `games/multiplay-template/src/net/matchSession.ts`'s existing protocol.
