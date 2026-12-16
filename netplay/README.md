# netplay

[![npm version](https://img.shields.io/npm/v/@domgame-netkit/netplay.svg?logo=npm)](https://www.npmjs.com/package/@domgame-netkit/netplay)

The match layer for deterministic multiplayer games: everything between "the lobby decided" and
"every machine is running the same frame". A game imports it rather than copying it.

- **`MatchSession`** — the protocol. A three-step reliable start handshake (`init` → `ready` →
  `start`), redundant unreliable input packets with a per-frame history digest, the host's pulse
  (tuning that moves mid-match, plus liveness), pause and resync onto one confirmed frame,
  periodic checkpoints and recovery, frame-advantage regulation, a stuck-match watchdog, and host
  migration.
- **`RollbackDriver`** — swaps lockstep's "wait for every input" for prediction and rollback
  (`rollback`), armed the first frame the host's pulse raises the budget above zero.
- **`MatchRunner`** — the frame loop: fixed-timestep accumulator, local vs lockstep vs rollback
  advance, stalls and capped catch-up, step mode, local history scrubbing, the confirmed snapshot a
  pause sync reads, checkpoint recovery. Driven by the game's clock; never calls
  `requestAnimationFrame` itself.

What a game supplies:

```ts
import { MatchRunner, MatchSession, seatOwners, type MatchGame } from '@domgame-netkit/netplay';

const myGame: MatchGame<MyConfig, MyInput> = {
	frameMs: 1000 / 60,
	idleInput: IDLE,
	inputCodec: { bytes: 2, encode, decode }, // one seat's input, fixed width
	configCodec: { encode, decode }, // validates the host's config on arrival
	hashState, // canonical fingerprint of a state
};

const session = new MatchSession({ game: myGame, link, isHost, hostId, peerIds, owners, config });
const runner = new MatchRunner<MyState, MyInput>({
	frameSeconds: 1 / 60,
	present: (confirmed) => playSoundsAndMaybeFinish(confirmed), // never sees a speculative frame
	onJump: (state) => redrawFrom(state),
});
runner.session = session;
runner.game = new MySimulation(config); // fullState / processFrame / restore, state has `tick`
runner.wire(session);
session.onStart(() => runner.start());
session.declareReady();

clock.onTick(() => {
	const step = runner.advance(() => sampleLocalInputs());
	if (step === 'running' || step === 'inspecting') draw(runner.game!.fullState);
});
```

A machine named in `peerIds` that owns no seat **watches**: it runs the same simulation, pauses and
resumes with everyone, and may leave at any time. Nobody waits for it, and its link does not set the
automatic delay.

`link` is a `MatchLink` — `send(to, ch, bytes, reliable)` and `onMessage` over whatever transport
the game uses. Developer tooling sees the match through an optional `MatchObserver`; the library
holds no global state.

Out of scope: transports, lobbies, rendering, audio, UI, and the game's own rules.
`examples/cli.ts` is a whole two-machine match in one process. See [docs/API.md](docs/API.md),
[docs/LIFECYCLE.md](docs/LIFECYCLE.md) and [docs/ADAPTER.md](docs/ADAPTER.md).

**Testing a match without two machines:** `@domgame-netkit/netplay/lab` runs N real sessions on virtual
time over a simulated lossy link and checks sync, truth and presentation on every frame —
[docs/LAB.md](docs/LAB.md).
