# netsignal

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
  and make the tables once: `DATABASE_URL=… pnpm migrate:postgres`. The store speaks Neon's HTTP
  SQL endpoint with one `fetch` per call, so it needs no driver.
- **Redis on Upstash** (Vercel dashboard → Storage → Upstash → Redis, connected to the project).
  It supplies `KV_REST_API_URL` and `KV_REST_API_TOKEN`; `UPSTASH_REDIS_REST_URL` and
  `UPSTASH_REDIS_REST_TOKEN` are read too. Redis wins when both are set.

Without either, every call but `/api/health` answers 503.

```bash
pnpm run deploy      # builds dist/vercel/ and deploys it to the Vercel project `@domgame-netkit/netsignal`
```

`GET /api/health` says which store a deployment is on: `"store":"shared"` is a working one.

## Limits worth knowing

- **No TURN.** Two players who cannot reach each other directly (symmetric NAT on either side,
  some mobile and office networks) cannot connect. The server never relays traffic.
- **Anyone may list a room.** There are no accounts. A room is owned by whoever holds its secret,
  and its id is a hash of that secret.
- **A host that vanishes stays listed for up to 90 s.** Joining it fails after the offer times out.

## API

All under `/api`, JSON, `?v=1`. Errors are `{ "error": { "code", "message" } }`.

| Route | Body / query | Reply |
| --- | --- | --- |
| `GET /rooms` | `game` | `{ rooms, now }` |
| `POST /host` | `{ game, secret?, room? }` | `{ id, secret, policy, offers }` |
| `POST /drop` | `{ game, secret }` | `{ ok }` |
| `POST /join` | `{ game, id, name, sdp }` | `{ offer, policy }` |
| `POST /answer` | `{ game, secret, offer, answer }` | `{ ok }` |
| `GET /answer` | `id`, `offer` | `{ answer }` — `null` until the host replied; read once |
| `GET /health` | | `{ ok, store }` |
