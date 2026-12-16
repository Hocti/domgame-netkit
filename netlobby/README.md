# netlobby

[![npm version](https://img.shields.io/npm/v/@domgame-netkit/netlobby.svg?logo=npm)](https://www.npmjs.com/package/@domgame-netkit/netlobby)

Transport-agnostic **lobby + peer-to-peer messaging** for netplay, plus an in-process **loopback
adapter** that makes network conditions a unit test.

Zero runtime dependencies. Your game talks to `INetLobby`; which transport is underneath (Steam,
a WebSocket relay, a WebRTC mesh, or the two at once) is a startup decision, not a code change.

```ts
import { LoopbackHub, Ch } from '@domgame-netkit/netlobby';

const hub = new LoopbackHub({
	seed: 'demo',
	impair: { latencyMs: 80, jitterMs: 20, lossPct: 5, reorderPct: 2, dupPct: 0 },
});

const host = hub.createPeer({ name: 'peter' });
const guest = hub.createPeer({ name: 'mary' });
await host.init();
await guest.init();

const room = await host.createRoom({ name: 'ranked', maxMembers: 4, data: { mode: 'versus' } });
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
   changes; rebuilding that over messages means writing a replication protocol _and_ getting a
   different one on every adapter.

---

## API

|                  |                                                                                                                                           |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| **identity**     | `init()` → `SelfInfo`, `self`, `dispose()`                                                                                                |
| **rooms**        | `listRooms(filters)` · `getRoomDetail` · `createRoom({ password? })` · `joinRoom(id, { password? })` · `leaveRoom` · live `room`          |
| **shared state** | `setRoomData` (host) · `setSelfData` · `setJoinable` (host)                                                                               |
| **admin**        | `kick(id, reason?, { ban? })` (host) · `transferHost` (host)                                                                              |
| **messaging**    | `send(to, channel, bytes, 'reliable' \| 'unreliable')` · `invite()`                                                                       |
| **events**       | `message` · `memberJoin` · `memberLeave` · `roomDataChanged` · `memberDataChanged` · `hostChanged` · `peerState` · `roomClosed` · `error` |

### Channels

A reliable stream head-of-line blocks: one lost packet stalls everything queued behind it. Never
share a queue between per-frame input and everything else, or a single drop freezes every player.

| `Ch`             | for                                                              | mode                                                                     |
| ---------------- | ---------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `Ch.input` (0)   | per-frame input                                                  | unreliable, tiny, never retransmitted — the next packet carries it again |
| `Ch.control` (1) | match start, parameter changes, disconnect rulings, state hashes | reliable                                                                 |
| `Ch.bulk` (2)    | chat, large payloads                                             | reliable — kept off `control` so a big send cannot delay a barrier       |
| `Ch.voice` (3)   | voice chat                                                       | unreliable — a late packet is worth nothing                              |
| `Ch.ping` (4)    | `PingMeter`'s questions and answers                              | unreliable                                                               |

`new PingMeter(lobby)` measures the round trip to every member, for a roster to show while no match
is running (`meter.of(id)`; `dispose()` it with the lobby). Every member has to run one.

### Who gets in: passwords and bans

Two capabilities say whether the transport itself guards the door, or leaves it to the game:

|                   | `caps.passwords`                                                                                   | `caps.bans`                                                                                    |
| ----------------- | -------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| what              | `createRoom({ password })` is kept by the transport; `joinRoom(id, { password })` is checked there | `kick(id, reason, { ban: true })` refuses that identity's later joins for the life of the room |
| refusal           | `wrong_password` (also for none given)                                                             | `banned`                                                                                       |
| others see        | `RoomBrief.locked` / `RoomDetail.locked`, never the password                                       | nothing — there is no list to read, edit or lift                                               |
| server · loopback | ✓                                                                                                  | ✓ (identity = the client's `identityToken`, else its connection)                               |
| Steam             | ✗ — refuse a password, keep your own (world-readable) in room data                                 | ✗ — a steamId is stable; keep your own list and re-kick                                        |

A ban on the WebSocket server is keyed on `WsLobbyOpts.identityToken` — a random string the app
generates once and keeps. It survives reconnecting and restarting; it does not survive a client
that throws its token away, and it cannot: the server's only alternative is the remote address,
which would ban everyone behind the same NAT or proxy. The password is held in the server's memory
as given (hashing it there protects against nothing — whoever can read that memory _is_ the
server), compared without an early exit, and never sent to anyone, members included. It travels
as typed, so over plain `ws://` it is as private as the network; and the hub does not limit guesses.
In a `P2pLobby` room the rendezvous asks for it first, before either machine learns the other's address;
`netsignal` also limits guesses (`too_many_tries`).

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

|                  | `unreliable` (UDP)                                                             | `reliable` (TCP)                            |
| ---------------- | ------------------------------------------------------------------------------ | ------------------------------------------- |
| drop             | yes                                                                            | **never** — modelled as a retransmit delay  |
| reorder          | yes                                                                            | **never** — arrival times clamped monotonic |
| duplicate        | yes                                                                            | never                                       |
| latency / jitter | yes (jitter is a random walk, so consecutive packets correlate like real ones) | yes                                         |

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
clock.runAll(); // or drain everything
```

---

## The hybrid transport: WebSocket + WebRTC

`WsLobby` takes an optional `rtc` block. With it, the same object becomes a two-lane transport:

```ts
const lobby = new WsLobby('wss://relay.example.com', {
	name: 'peter',
	rtc: { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] },
});
```

|              | carried by                                                                         |
| ------------ | ---------------------------------------------------------------------------------- |
| `reliable`   | always the WebSocket — ordered, never lost, head-of-line blocks                    |
| `unreliable` | an `RTCDataChannel` **to the peers that have one**, the WebSocket to everyone else |

The signalling travels over the same socket, so there is no second server to run and no second
address to configure. Once a channel opens, that peer's `unreliable` traffic stops passing through
the server entirely.

**Nothing above the transport is told which wire it got.** The game asks for one of two lanes —
slow and certain, or fast and lossy — exactly as it does on Steam. A room can be half direct and
half relayed, and can change halfway through a match; that is the ordinary state of a mesh on the
real internet, and no code above this line has a case for it.

### What "fallback" actually means here

A significant fraction of players sit behind a NAT that STUN cannot punch through. Without a TURN
server those peers cannot have a direct path — and that is not an error to report. Every failure
resolves to the same observable thing: the link goes to `'none'`, the next `unreliable` send takes
the socket, and nobody is told. Attempts have a deadline (8 s by default) because ICE will sit in
`checking` for far longer than a match can wait.

`caps.unreliable` is true the moment `rtc` is _asked for_, not when a channel opens. `caps` is read
once, to size things like a redundant-input budget, and a link can be direct then and relayed a
minute later. Over-budgeting costs a little bandwidth; under-budgeting drops inputs. Only one of
those is recoverable.

`caps.topology` stays `'relay'`, for the same reason in the other direction: a _partial_ mesh must
not describe itself as a mesh, or the one optimisation that reads it — having a peer forward
another peer's packet — becomes a detour for every relayed pair.

For a diagnostics overlay, `lobby.linkOf(peerId)` and `lobby.onLink(cb)` report the current lane
per peer. Deliberately outside `INetLobby`: Steam cannot answer this, and nothing may _behave_
differently based on it.

---

## Being the server

`server/create.ts` is the server as a library, so an application can host rather than connect:

```ts
import { createNetlobbyServer } from '@domgame-netkit/netlobby/server';

const server = await createNetlobbyServer({ port: 0, host: '0.0.0.0', honest: true, control: false });
console.log(server.url); // ws://0.0.0.0:54123 — hand this to the other players
await server.close();
```

Same code as `server/main.ts` runs, so a game tested against a locally hosted room is tested
against production. A desktop build already carries a node runtime, which makes this a LAN game
that works with the internet unplugged, and a match nobody has to deploy anything for.
`packages/electron_shell` in the consuming repo wires it to an IPC call and starts it only when a
player asks — a listening socket is not something to open at launch.

**`maxRooms: 1` is what a game hosting its own match wants.** The server exists to carry one room,
so there is nothing to browse: a joiner lists, finds the only room, and goes straight into it. The
cap belongs here rather than in the game's UI because the UI constrains only the copy of the game
it ships with, and the socket is open to anything that can reach the port — with the cap, a
stranger who connects can join the room that is there and cannot open another beside it. The slot
frees when the room empties, so a host that left can host again without restarting.

```ts
const server = await createNetlobbyServer({ port: 0, honest: true, control: false, maxRooms: 1 });
```

> **On hosting the relay itself:** it needs a long-lived WebSocket, so a serverless platform whose
> functions are request-scoped (Vercel's included) cannot run it. Anything that gives you a
> persistent process — a VM, Fly, Render, Railway — or Cloudflare's Durable Objects can. A game
> that has only such a platform uses `P2pLobby`, below, which needs no relay at all.

---

## No server at all: `P2pLobby`

A browser cannot listen on a socket, so it cannot be the server above. It can still be the room:
**the host's page runs the hub**, and every other player holds a WebRTC data channel to it.

```ts
import { P2pLobby } from '@domgame-netkit/netlobby';
import { SignalClient } from '@domgame-netkit/netsignal';

const lobby = new P2pLobby({
	name: 'ann',
	rendezvous: new SignalClient('https://your-signal.vercel.app', 'your.game.id'),
	iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],
});
await lobby.init();
await lobby.createRoom({ name: 'den', maxMembers: 4 }); // this page is now the room server
// elsewhere: (await lobby.listRooms()) → lobby.joinRoom(id)
```

The one thing two browsers cannot do unaided is find each other, so there is still a
**rendezvous**: a place to list the room and to pass one offer and one answer. It holds no
connection and carries no game traffic, which is why plain HTTP on a serverless platform is
enough. `Rendezvous` is an interface; [`@domgame-netkit/netsignal`](https://github.com/Hocti/netsignal) is the
implementation, and its `SignalClient` fits it as it is.

Inside the room nothing is new. The hub is `ServerHub`, the players are `WsLobby` clients whose
socket happens to be a data channel (`WsLobbyOpts.socket`), so room rules, passwords, bans, member
data and the fast lane between players are the code the relay runs. What does differ:

|                                              | relay server                        | `P2pLobby`                                                                                                                              |
| -------------------------------------------- | ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| the host leaves                              | the room migrates to another member | the room closes (`roomClosed`, `hostClosed`), unless it was handed over first                                                           |
| `transferHost`                               | at once                             | the next host connects to everyone, then the room moves to its page, under the same id; rejects `peer_unreachable` with nothing changed |
| two players with no direct path              | relayed by the server               | relayed by the host                                                                                                                     |
| a player with no direct path **to the host** | n/a                                 | cannot join (`peer_unreachable`) without a TURN server                                                                                  |
| listing                                      | the server's own                    | the rendezvous', refreshed as the room changes                                                                                          |

### Who can find the room

| `createRoom({ … })`     | in `listRooms()` | to get in                  |
| ----------------------- | ---------------- | -------------------------- |
| nothing more            | yes              | pick it, or know its id    |
| `password`              | yes, as `locked` | the same, and the password |
| `visibility: 'private'` | no               | know its id                |

The id is what friends share, as text or in a link (`roomLink` / `readRoomCode` in `netsignal`). It
works for any number of players and stays the same when the room is handed to another host.
`lobby.visibility` says what the room this machine runs was opened as.

### TURN

Some networks (a symmetric NAT, some mobile carriers and offices) let no direct path through. A
player there needs a TURN server, which relays the traffic; one of the two having it is enough.
None ships here, so a game takes one from its player:

```ts
const relay = turnIceServer({ url: 'turn.example.com:3478', username, credential }); // null: not an address
if (relay && (await probeTurn(relay))) save(relay); // true once it hands out an address
new P2pLobby({ name, iceServers: () => [STUN, ...(saved ? [saved] : [])] }); // read for every connection
```

A `peer_unreachable` error says what there was to connect with, so the player can be told what to
do: `err.path` is `{ turn, local, remote }`, each side a list of `host` / `srflx` / `relay`. No
`srflx` on one side: that network blocks UDP. `turn` without a local `relay`: that TURN server does
not work. `lobby.pathTo(peerId)` says how a connected peer is reached: `{ via, relayed, rttMs }`.

`lobby.listed` is false while the rendezvous cannot be reached: the room goes on, but nobody new can
find it. `lobby.onListed(cb)` says when that changes.

### Dropping off the network: `resumeMs`

By default a guest whose connection goes quiet is out of the room after `disconnectGraceMs`. With
`resumeMs` set, their place is kept for that long while both machines make a new connection
through the rendezvous, and the game goes on from where it was: **everything sent reliably
meanwhile arrives, once and in order**.

```ts
const lobby = new P2pLobby({ name, rendezvous, iceServers, resumeMs: 15_000 });
lobby.on('peerState', ({ id, state }) => {
	// 'unstable': out of contact. 'connected': back. Everyone in the room hears about a guest;
	// a guest hears it about the host when it is their own network that failed.
});
```

- A browser needs 5 to 6 s to notice, and a new connection about 2 s more. `resumeMs` starts when it
  notices, so a match that should never go on without them waits 7 s longer than that
  (`peerTimeoutMs` in `netplay`). One that waits less goes on alone, and they come back to the room.
- Past `resumeMs` the guest has left (`memberLeave`, reason `timeout`) and is told `roomClosed`, with the same reason.
- It needs a listed room and a guest who joined from the list. An invited guest has no way back.
- Set the same value on every machine. A host without it answers as before. To let the host choose,
  pass a function that reads the room's data: it is asked each time somebody drops off.

Closing or leaving the page ends the connection at once, with or without `resumeMs`.

### No rendezvous either: invites

Without `rendezvous` a room is listed nowhere, and the players carry the WebRTC handshake to each
other in a chat app:

```ts
// host
const lobby = new P2pLobby({ name: 'ann', game: 'your.game@1.2.0', iceServers });
await lobby.init();
await lobby.createRoom({ name: 'den', maxMembers: 4 });
const { code } = await lobby.createInvite();
send(inviteLink(location.href, code)); // https://…/#join=<code>, short enough for a QR code
await lobby.acceptReply(replyFromGuest); // → { name }

// guest: the page was opened on that link, or the code was pasted
const { code, joined } = await lobby.answerInvite(inviteInLink(location.href) ?? pasted);
send(code); // back to the host
await joined; // in the room
```

**One invite admits one guest, and a reply always has to travel back.** WebRTC needs both
machines' addresses before either can be reached; a link alone carries only the host's. Invites
work beside a rendezvous too.

---

## The dev server

A WebSocket relay that pretends to be a UDP mesh, with a control page for breaking it on purpose.

```bash
bun server/main.ts              # or: node server/main.ts   (pnpm serve / pnpm serve:bun)
node server/main.ts --port 8787 --preset bad --seed repro-42
node server/main.ts --honest    # public relay: no impairment, no control page
```

Runs **straight from source on node 24+ and on bun, with no dependencies and no build step** —
the point being that someone can download the folder onto a bare machine and host their own.
Open `http://localhost:8787/` for the control page: presets, per-link sliders, live rooms, and
per-peer **kill** / **freeze**.

> **freeze is the valuable one.** It keeps the socket open and stops all traffic — a hung machine
> or a pulled cable. Only that exercises the netcode's timeout path; a killed peer announces
> itself, so it never does.

### Why a TCP server pretends to lose packets

Everything really travels over WebSocket, so nothing is ever truly lost. The point is the
opposite of realism: the game must be developed against a transport that behaves like the one it
ships on. In dev mode the server reports `unreliable: true` and drops, reorders and duplicates
anything sent unreliably, exactly as Steam's UDP path would. `--honest` stops pretending —
`unreliable: false`, no impairment — which is what a public relay should be, and makes the
netcode take its reliable-only path for real.

### Two runtimes, two socket paths

|      | WebSocket                                   | why                                                                                                                                      |
| ---- | ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| node | hand-rolled RFC 6455 in `server/wsframe.ts` | keeps the dependency count at zero                                                                                                       |
| bun  | bun's native server (`server/bunws.ts`)     | bun's `node:http` does not flush raw writes on an upgraded socket, so the hand-rolled path completes the handshake and then goes nowhere |

Everything above the socket — rooms, relay, impairment — is one shared implementation, and
`RoomDirectory` is shared with the in-process adapter too. Only the bottom inch differs.

> Files reachable from `server/main.ts` stay inside node's **strip-only** TypeScript subset: no
> parameter properties, and relative imports carry explicit `.ts` extensions
> (`rewriteRelativeImportExtensions` turns them back into `.js` on emit). Step outside it and the
> server still works under bun and vitest while silently breaking under node.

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
	async make(n) {
		/* n connected, init()ed lobbies */
	},
	async settle() {
		/* wait until nothing is in flight */
	},
	teardown() {
		/* ... */
	},
}));
```

Anything the suite relies on is part of the contract; anything it does not check is a place two
adapters may quietly disagree. The loopback tests run it three times — as a mesh with an
unreliable channel, as a reliable-only relay, and with no transport-held password or ban (Steam's
arrangement) — because "the transport is worse" must never mean "the contract differs". A harness
may also supply `reconnect(peer)` — a new connection for the same identity — and the ban case runs
against it.

> **Size limits are checked against the mode you asked for**, even where the transport upgrades
> unreliable sends to reliable. Letting a packet exceed one datagram just because today's
> transport is TCP is how a game that runs fine in a browser starts dropping input on Steam.

---

## Status

|                                                       |                                                                                                         |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| interface, types, capabilities                        | done                                                                                                    |
| loopback adapter + impairment + virtual clock         | done                                                                                                    |
| WebSocket dev server + control page (node & bun)      | done                                                                                                    |
| conformance suite                                     | done — the suite run against **seven** worlds                                                           |
| WebRTC fast lane + automatic relay fallback           | done — `new WsLobby(url, { rtc: {} })`                                                                  |
| embeddable server (`@domgame-netkit/netlobby/server`) | done                                                                                                    |
| browser demo page                                     | next                                                                                                    |
| Steam adapter                                         | lives in the consuming repo — it must share one `steamworks-ffi-node` instance with the rest of the app |

## Scripts

```bash
pnpm test        # conformance ×6 worlds + rtc fallback + impairment + framing + clock
pnpm typecheck
pnpm build       # dist/netlobby.mjs + .iife.js + dist/types
pnpm serve       # dev server on node   (pnpm serve:bun for bun)
```

MIT © hocti
