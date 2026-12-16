# netdir

[![npm version](https://img.shields.io/npm/v/@domgame-netkit/netdir.svg?logo=npm)](https://www.npmjs.com/package/@domgame-netkit/netdir)

A **room directory** for self-hosted multiplayer games. Hosts announce an address; players read
the list and connect straight to the host. The directory never carries a packet of the game.

Zero runtime dependencies. Runs from source on node 24+ and on bun with no build step, and on a
request-scoped serverless platform (Vercel included) with a KV backend.

```bash
node server/main.ts --host 0.0.0.0 --port 9000 --control
```

```ts
import { RoomListing, listRooms } from '@domgame-netkit/netdir';

// the host, once its own game server is listening on 8787
const listing = new RoomListing('http://rooms.example.com:9000', {
	game: 'example.my-game',
	name: "peter's room",
	hostName: 'peter',
	address: { port: 8787 }, // no host: the directory fills in where the announcement came from
	players: 1,
	maxPlayers: 4,
	locked: true,
});
await listing.start(); // announces, then heartbeats until you stop it
await listing.update({ players: 3, state: 'playing' });
await listing.stop();

// a player
const { rooms } = await listRooms('http://rooms.example.com:9000', { game: 'example.my-game' });
rooms[0].url; // → "ws://203.0.113.7:8787", hand it to your own transport
```

---

## What this is, and what it deliberately is not

It answers **one** question: _what rooms exist for this game, and what address is each one at?_

It is not a lobby, not a relay and not a matchmaker. It never sees a member list, a ready flag, an
input packet or a password. Once a player has an address, the directory is out of the story — the
player opens a connection to the host's own server, and everything after that is between those two
machines. Compare [`@domgame-netkit/netlobby`](https://github.com/Hocti/netlobby), which is the layer that _does_
carry a match, and which a host runs in its own process.

That boundary is the whole design:

|                                               | who does it                            |
| --------------------------------------------- | -------------------------------------- |
| "who is hosting a game of mine right now?"    | **netdir**                             |
| "let me into that room, here is the password" | the host's own server                  |
| "here are my inputs for frame 812"            | the host's own server, or peer-to-peer |

A directory that answered the second question would need to know the room's rules, its members and
its lifecycle — which is a lobby server, and a lobby server is not something a player can be asked
to deploy.

### The consequence worth knowing before you build on it

**The host must be reachable at the address it announces.** The directory infers the address from
where the announcement came from, which is correct, and cannot do anything about a router that is
not forwarding the port. Players on the same LAN are fine; players across the internet need the
host to have forwarded that port, or a public address.

There is no NAT traversal here and nothing pretends otherwise. Doing it properly means exchanging
WebRTC signalling and then running the lobby protocol over a datachannel — a real feature, and one
that belongs in the transport rather than in the noticeboard.

---

## One directory, many games

Every announcement carries a `game`, and **every query must name one**. Rooms of other games are
invisible, not merely uninteresting: a client that forgot to filter would show its players rooms
running a different build of a different game, and `GET /api/rooms` with no `game` is a
`bad_request` rather than "everything".

```
GET /api/rooms?v=1&game=example.my-game → only my-game rooms
GET /api/rooms?v=1                      → 400 bad_request
```

Use an id you own (`example.my-game`), not `game`. Ids are compared verbatim — no case folding, no
normalisation, because a directory that quietly merged `MyGame` and `mygame` would quietly split them
again the day somebody fixed the case.

---

## Liveness is a TTL, not a socket

A listing lives for `ttlMs` (60 s by default) and the host refreshes it every `heartbeatMs` (20 s
— three tries inside one TTL, so a single lost request is not a disappearance). Stop refreshing
and the room falls off the list.

`RoomListing` owns that timer for you, takes the interval from the server's own answer rather than
guessing it, and **never throws from a heartbeat**: a directory that blinks must not take a running
match down with it, and everyone already in the room is unaffected either way. The failure lands on
`listing.lastError` and on the `onError` callback, for a UI that wants to show "not listed right
now" without treating it as fatal.

This is why the protocol is HTTP and not a WebSocket, and the trade is deliberate:

- **A socket would remove a dead room instantly.** A TTL leaves it listed for up to a minute, and
  the player who presses Join on it gets a connection refusal — a case every client already has to
  handle, because a host can also vanish between the list and the press.
- **A TTL runs on a platform that cannot hold a socket open.** That is the entire free-tier
  serverless world, and it is the difference between a directory existing and a directory being a
  plan.

---

## The wire

Plain HTTP, JSON bodies, versioned by a `v` query parameter. Inspectable with `curl`, which is how
you check whether your room is listed without the game running.

|        |                           |                                                                |
| ------ | ------------------------- | -------------------------------------------------------------- |
| `POST` | `/api/announce`           | first announce (no `id`), or refresh (`id` + `secret`)         |
| `POST` | `/api/drop`               | remove a listing early instead of waiting out its TTL          |
| `GET`  | `/api/rooms?game=…&max=…` | the list — the one endpoint a player calls                     |
| `GET`  | `/api/health`             | liveness and counts, safe to expose                            |
| `GET`  | `/api/state`              | everything, every game — **control page only**, off by default |

The first announce mints a public `id` and a private `secret`. The `secret` is what makes "refresh
my listing" different from "edit anyone's": it is returned on every announce, never appears in a
listing, and never goes in a storage key. There is no account system and there is not going to be
one — this is a noticeboard, and the only thing it must get right is that a stranger cannot take
your pin out of it.

A refresh naming a room that has **already expired** is answered as a fresh announce with a new
id, not as an error. That is what a host hits after its own network was out for longer than one
TTL, and putting the room back is the useful thing to do about it.

### The address

`address.port` is required; `address.host` is optional and usually omitted. Leave it out and the
directory fills in the address the announcement arrived from — the host knows the port, which
nobody else can know, and the directory knows the address, which the host cannot discover from
behind its own router.

Give it explicitly for the two cases where that inference is wrong: a DNS name you would rather
players saw, and an announcement made on behalf of a different machine.

---

## Running one

### As a command

```bash
node server/main.ts                                   # loopback:9000, no control page
node server/main.ts --host 0.0.0.0 --port 9000 --control
node server/main.ts --ttl 120 --heartbeat 40          # seconds
node server/main.ts --trust-proxy                     # ONLY behind a proxy that rewrites XFF
bun server/main.ts                                    # same thing on bun
```

`--control` serves the page at `/` and enables `/api/state`. It has **no authentication and is not
getting any** — it is a debugging tool, so anything reachable from outside a trusted network simply
does not have one, rather than having one behind a flag somebody can flip.

Two limits live in the router, so every entry point has them: a request body over 64 KB is
refused (`too_large`, 413), and one client address may make 240 API requests a minute
(`rate_limited`, 429; `requestsPerMinute` on `makeRouter`, `0` to switch off). The client gives up
on a request after `REQUEST_TIMEOUT_MS` (8 s; `timeoutMs` per call) and says so.

`--trust-proxy` reads the client address from `x-forwarded-for`. That header is client-supplied, so
turning it on where nothing in front overwrites it lets anyone list a room at any address they
like. On a directly-exposed server, leave it off.

### As a library

```ts
import { createNetdirServer } from '@domgame-netkit/netdir/server';

const dir = await createNetdirServer({ port: 9000, host: '0.0.0.0', control: false });
console.log(dir.httpUrl);
await dir.close();
```

### On Vercel

`api/index.ts` and `vercel.json` are the deployment. Everything routes to one handler wrapping
`@domgame-netkit/netdir/router` — the same router the CLI runs, so a client tested against a local directory is
tested against the hosted one.

**One thing must be configured.** A serverless function shares no memory with the next invocation,
so the default in-process store is always empty there and every room list comes back with nothing
— a failure that looks exactly like "nobody is announcing". Supply a KV backend:

```bash
vercel env add KV_REST_API_URL     # Upstash / Vercel KV REST endpoint
vercel env add KV_REST_API_TOKEN
vercel deploy
```

`KvStore` talks to it through four closures (`get` / `set` / `del` / `scan`), so no SDK is
installed and the zero-dependency rule survives the serverless deployment too. Any KV with a TTL
fits; `api/index.ts` ships the Upstash REST flavour because that is what Vercel KV is.

A hosted deployment is HTTPS, which is worth noting for a game that runs in a browser tab: a page
served over HTTPS cannot announce to a plain-HTTP directory.

---

## Storage

|               | for                                                     | notes                                      |
| ------------- | ------------------------------------------------------- | ------------------------------------------ |
| `MemoryStore` | the CLI, an embedded directory                          | one `Map`, gone when the process exits     |
| `KvStore`     | serverless, or several instances behind a load balancer | one JSON blob per room, TTL by the backend |

Both are run against **one conformance suite** (`test/store.test.ts`), for the same reason netlobby
runs one over its adapters: this is a seam where "works in the CLI, empty on Vercel" is exactly the
bug that would otherwise ship.

Writing another is five methods. Key it however your backend likes, but keep `expires` inside the
value and filter on it in `get`/`list` as well as in `sweep` — on a serverless deployment there is
no sweeper running at all.

---

## Scripts

```bash
pnpm test        # registry, router, both stores, and the client against the real router
pnpm typecheck
pnpm build       # dist/netdir.mjs + .iife.js + dist/{router,server}.{mjs,cjs} + dist/types
pnpm serve       # node server/main.ts   (pnpm serve:bun for bun)
```

MIT © hocti
