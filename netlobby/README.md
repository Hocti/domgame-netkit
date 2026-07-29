# netlobby

Transport-agnostic **lobby + peer-to-peer messaging** for netplay, plus an in-process **loopback
adapter** that makes network conditions a unit test.

Zero runtime dependencies. Your game talks to `INetLobby`; which transport is underneath (Steam,
a WebSocket relay, WebRTC one day) is a startup decision, not a code change.

```ts
import { LoopbackHub, Ch } from 'netlobby';

const hub = new LoopbackHub({ seed: 'demo', impair: { latencyMs: 80, jitterMs: 20, lossPct: 5, reorderPct: 2, dupPct: 0 } });

const host = hub.createPeer({ name: 'peter' });
const guest = hub.createPeer({ name: 'mary' });
await host.init();
await guest.init();

const room = await host.createRoom({ name: 'ranked', maxMembers: 4, data: { mode: 'pong' } });
await guest.joinRoom(room.id);

guest.on('message', (m) => console.log('got', m.data, 'from', m.from));
host.send('all', Ch.input, new Uint8Array([1, 2, 3]), 'unreliable');
```

---

## What this layer is, and is not

It answers exactly two questions: **who is in the room**, and **get these bytes to that peer**.

It knows nothing about frames, inputs, prediction or rollback — that belongs one layer up. Three
rules shaped the API:

1. **Bytes, not objects.** `send()` takes a `Uint8Array`. Steam's P2P layer is bytes with a hard
   per-datagram limit; an interface that quietly `JSON.stringify`d for you would let a packet grow
   to 4 KB, work perfectly against a local mock, and drop silently on Steam.
2. **Capabilities, not optional methods.** Adapters genuinely differ. They declare what they can
   do (`caps`) so a UI can hide what is impossible instead of discovering it from a rejection.
3. **Shared lobby state is metadata, not messages.** Ready flags, rules and character picks go in
   `setRoomData` / `setSelfData`. Steam replicates lobby data to joiners for free and reports
   changes; rebuilding that over messages means writing a replication protocol *and* getting a
   different one on every adapter.

---

## API

| | |
| --- | --- |
| **identity** | `init()` → `SelfInfo`, `self`, `dispose()` |
| **rooms** | `listRooms(filters)` · `getRoomDetail` · `createRoom` · `joinRoom` · `leaveRoom` · live `room` |
| **shared state** | `setRoomData` (host) · `setSelfData` · `setJoinable` (host) |
| **admin** | `kick` (host) · `transferHost` (host) |
| **messaging** | `send(to, channel, bytes, 'reliable' \| 'unreliable')` · `invite()` |
| **events** | `message` · `memberJoin` · `memberLeave` · `roomDataChanged` · `memberDataChanged` · `hostChanged` · `peerState` · `roomClosed` · `error` |

### Channels

A reliable stream head-of-line blocks: one lost packet stalls everything queued behind it. Never
share a queue between per-frame input and everything else, or a single drop freezes every player.

| `Ch` | for | mode |
| --- | --- | --- |
| `Ch.input` (0) | per-frame input | unreliable, tiny, never retransmitted — the next packet carries it again |
| `Ch.control` (1) | match start, parameter changes, disconnect rulings, state hashes | reliable |
| `Ch.bulk` (2) | chat, large payloads | reliable — kept off `control` so a big send cannot delay a barrier |

### Ordering guarantee

A room snapshot is applied **before** the events describing the change, so inside a `memberJoin`
handler `lobby.room` already contains the new member. Every adapter must offer this, or every UI
ends up re-querying on every notification.

---

## The loopback adapter

`LoopbackHub` runs several `INetLobby` peers in one process over a **virtual clock** and a
**simulated network**. A ten-minute match on a 250 ms link finishes in milliseconds and produces
the same result every run.

```ts
const hub = new LoopbackHub({ seed: 'repro-42', impair: PRESETS.bad });
hub.impair.setLink(a.self!.id, b.self!.id, { latencyMs: 300, jitterMs: 50, lossPct: 10, reorderPct: 5, dupPct: 1 });
```

Impairment is per **directed** link, because the interesting failures are asymmetric — a bad
uplink is a different problem from being far away. The two modes take deliberately different
paths:

| | `unreliable` (UDP) | `reliable` (TCP) |
| --- | --- | --- |
| drop | yes | **never** — modelled as a retransmit delay |
| reorder | yes | **never** — arrival times clamped monotonic |
| duplicate | yes | never |
| latency / jitter | yes (jitter is a random walk, so consecutive packets correlate like real ones) | yes |

Presets: `perfect` · `lan` · `good` · `bad` · `awful`.

Every random decision comes from a seeded `Rng`. That is the whole point: a desync found under
"bad network, seed `repro-42`" has to be replayable, or it cannot be debugged. Never reach for
`Math.random()` in this path.

### Virtual clock

Auto by default — it pumps itself, one macrotask per virtual timestamp, so `await
lobby.createRoom(...)` just works and the tests read like any other adapter's. Pass a
`new VirtualClock({ auto: false })` when you want to step time by hand and inspect the world
between steps:

```ts
const clock = new VirtualClock({ auto: false });
const hub = new LoopbackHub({ clock });
// ...nothing resolves until:
clock.advance(16); // one frame
clock.runAll();    // or drain everything
```

---

## Conformance suite

`test/conformance.ts` exports `runConformance(makeHarness)` — **one suite, every adapter**. Almost
all development happens against loopback, but what ships runs on Steam, so a single set of
assertions both must satisfy is the only real defence against "works on the mock, breaks on
Steam".

Adding an adapter means writing ten lines of `Harness`:

```ts
runConformance(() => ({
  name: 'my-transport',
  async make(n) { /* n connected, init()ed lobbies */ },
  async settle() { /* wait until nothing is in flight */ },
  teardown() { /* ... */ },
}));
```

Anything the suite relies on is part of the contract; anything it does not check is a place two
adapters may quietly disagree. The loopback tests run it twice — once as a mesh with an unreliable
channel, once as a reliable-only relay — because "the transport is worse" must never mean "the
contract differs".

> **Size limits are checked against the mode you asked for**, even where the transport upgrades
> unreliable sends to reliable. Letting a packet exceed one datagram just because today's
> transport is TCP is how a game that runs fine in a browser starts dropping input on Steam.

---

## Status

| | |
| --- | --- |
| interface, types, capabilities | done |
| loopback adapter + impairment + virtual clock | done |
| conformance suite | done (37 assertions, two worlds) |
| WebSocket dev server + browser demo | next |
| Steam adapter | lives in the consuming repo — it must share one `steamworks.js` instance with the rest of the app |
| WebRTC adapter | reserved; needs a signalling directory before `caps.listRooms` can be true |

## Scripts

```bash
pnpm test        # conformance + impairment + clock
pnpm typecheck
pnpm build       # dist/netlobby.mjs + .iife.js + dist/types
```

MIT © hocti
