# netsignal

[![npm version](https://img.shields.io/npm/v/@domgame-netkit/netsignal.svg?logo=npm)](https://www.npmjs.com/package/@domgame-netkit/netsignal)

A rendezvous for browser-hosted game rooms: **a room list and a mailbox for one WebRTC offer and
its answer**, over plain HTTP. It holds no connection open and carries no game traffic, so it runs
on a request-scoped serverless platform (Vercel) as well as on any box with node.

Players connect to each other with WebRTC. Two browsers cannot do that unaided: each must first
learn the other's session description. This server is where they leave them.

```
host                         netsignal                         player
 │  POST /api/host {room} ─────▶ lists the room
 │                              ◀───────── GET /api/rooms ──────  │
 │                              ◀───── POST /api/join {offer} ──  │
 │  POST /api/host ───────────▶ hands over waiting offers
 │  POST /api/answer {answer} ─▶ keeps it for the player
 │                              ◀──────── GET /api/answer ──────  │
 └────────────────────── WebRTC, directly ─────────────────────── ┘
```

A host refreshes its room every 30 s and the record expires after 90 s without one. While the
room accepts players the host also collects offers every 2.5 s; a full or locked room costs one
request per heartbeat.

For fixed IDs, configure `SignalClient` with a persistent random `fixedRoomKey` and pass
`{ fixedId: true }` to the third parameter of `host` (or in `P2pLobby.createRoom` options).
Store the key with the host's local settings and keep it out of room data and invite links.
Each game has separate fixed IDs for public and private rooms. By default, each opening
receives a random ID.

## Use

```ts
import { SignalClient } from '@domgame-netkit/netsignal';

const signal = new SignalClient('https://your-deployment.vercel.app', 'your.game.id');

// host
const hosting = await signal.host(
	{ name: 'My room', hostName: 'ann', players: 1, maxPlayers: 4, joinable: true, locked: false, data: {} },
	{ onOffer: async (offer) => ({ sdp: await answerFor(offer.sdp) }) }
);
hosting.update({ ...room, players: 2 });
await hosting.close();

// player
const rooms = await signal.list();
const answerSdp = await signal.join(rooms[0].id, offerSdp, { name: 'bob' });
```

A request that fails is retried where that is safe: a joining player keeps asking for the answer
until the offer expires, and a host keeps its room alive with growing pauses while the server is
away (`onReachable(false)`, then `onReachable(true)`). The room leaves the list when the page closes.
`hosting.watch(ms)` collects offers quickly for a while, even for a room that takes nobody.

### Passwords, private rooms, links

- **`room.password`**: the server checks it before a player's offer reaches the host. Until it is right,
  the host never hears of the player and the player gets no description of the host, so neither learns
  the other's address. A wrong one is `wrong_password`. Five wrong ones from one address (`maxTries`),
  or a hundred from everybody (`maxRoomTries`), and the room answers `too_many_tries` until ten
  minutes after the first (`triesMs`). The server keeps a hash of it.
- **`room.private`**: in no list. Whoever knows its id can join.
- **`roomLink(pageUrl, id)`**: an address that leads any number of players to the room.
  `roomInLink(location.href)` reads it back; `readRoomCode(text)` takes a pasted link or bare id.
- **Another machine can take the room over**: `hosting.release()` on the old one,
  `signal.adopt(listing, room, handlers)` on the new one. The id, and every link, stays good.

`@domgame-netkit/netlobby`'s `P2pLobby` takes a `SignalClient` as its `rendezvous` and does the WebRTC half:
the host's page becomes the room server and every player holds a data channel to it.

## Run it

```bash
node server/main.ts --port 9100            # one process; rooms live in memory
```

### Vercel

Serverless functions share no memory between requests, so a deployment needs a shared store —
one of:

- **Postgres on Neon.** Set `DATABASE_URL` on the project to the database's connection string,
  and the tables are made on first use. The store speaks Neon's HTTP
  SQL endpoint with one `fetch` per call, so it needs no driver.
- **Redis on Upstash** (Vercel dashboard → Storage → Upstash → Redis, connected to the project).
  It supplies `KV_REST_API_URL` and `KV_REST_API_TOKEN`; `UPSTASH_REDIS_REST_URL` and
  `UPSTASH_REDIS_REST_TOKEN` are read too. Redis wins when both are set.

Without either, every call but `/api/health` answers 503.

```bash
pnpm run deploy      # builds dist/vercel/ and deploys it to the Vercel project `@domgame-netkit/netsignal`
```

`GET /api/health` says which store a deployment is on: `"store":"shared"` is a working one.

### Optional Cloudflare Realtime TURN

Create a dedicated key with `npx cf realtime turn keys create --name netsignal-production`.
Set its ID and secret as `TURN_KEY_ID` and `TURN_KEY_API_TOKEN` in Vercel's Production environment.
Set `TURN_ALLOWED_ORIGINS` to a comma-separated list of exact HTTPS game origins without trailing
slashes, then deploy. All three variables are optional as a group.

`POST /api/turn` issues one-hour credentials for a live room. Guests pass the room password for
password-protected rooms, and hosts prove ownership with the room secret. Shared limits per hour
are 32 per client IP (IPv6 prefix), 80 per room, and 250 per deployment store. The site list
applies to browser origins. HTTP clients can claim an origin, and issued credentials can be
reused until they expire, so these limits mitigate abuse in anonymous deployments.

Updated P2P clients gather relay candidates alongside their existing ICE candidates. WebRTC
can use direct paths and falls back to a relay as needed. With TURN disabled or unavailable,
clients continue with their existing ICE servers. Cloudflare carries relay traffic.

## Limits worth knowing

- **Direct paths can fail.** Some mobile and office networks need a configured TURN relay.
- **Anyone may list a room.** There are no accounts. A room is owned by whoever holds its secret,
  and its id is a hash of that secret.
- **A host that crashes stays listed for up to 90 s.** Joining it fails after the offer times out.

## API

All under `/api`, JSON, `?v=1`. Errors are `{ "error": { "code", "message" } }`.

| Route | Body / query | Reply |
| --- | --- | --- |
| `GET /rooms` | `game` | `{ rooms, now }` |
| `POST /host` | `{ game, secret?, room? }` | `{ id, secret, policy, offers }` |
| `POST /drop` | `{ game, secret }` | `{ ok }` |
| `POST /join` | `{ game, id, name, sdp, password? }` | `{ offer, policy }` |
| `POST /answer` | `{ game, secret, offer, answer }` | `{ ok }` |
| `GET /answer` | `id`, `offer` | `{ answer }` — `null` until the host replied; stays readable for 15 s after the first read |
| `GET /health` | | `{ ok, store }` |
| `POST /player` | | `{ id }` — a public UUID for a new player. The caller persists it. |
