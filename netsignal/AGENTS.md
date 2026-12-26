# netsignal — agent notes

A room list plus a WebRTC offer/answer mailbox over HTTP. [README.md](README.md) has the protocol
and the deployment; this file is what will bite you.

## Layout

```
src/types.ts        RoomInfo, Offer, Answer, SignalPolicy, SignalError
src/protocol.ts     routes, request/response shapes, all input validation
src/rendezvous.ts   the rules: ownership, expiry, mailbox limits. No I/O but the store.
src/store.ts        SignalStore + MemoryStore + RedisStore (+ upstashCall) + PostgresStore (+ neonHttpCall)
src/link.ts         a room's link and code, written and read
src/client.ts       SignalClient (list / host / join) and Hosting (heartbeat + offer collection)
server/router.ts    one request → one reply, no runtime attached. Every deployment wraps THIS.
server/create.ts    node:http        server/main.ts   the CLI
api/index.ts        the serverless handler (GET / POST / OPTIONS exports); picks Redis, else Postgres
scripts/vercel-output.mjs   bundles api/index.ts into dist/vercel/ for `vercel deploy`
scripts/deploy.mjs          deploys a copy of dist/vercel/ from outside git (Vercel blocks an unknown git author)
test/store.test.ts  ONE conformance suite, run against every store
```

## Traps

1. **Node runs the CLI strip-only.** No parameter properties, no enums, relative imports with an
   explicit `.ts`. Everything reachable from `server/main.ts` stays in that subset.
2. **Random room IDs are hashes of their secrets.** Fixed IDs are derived from a game, the room’s
   visibility and a persistent host key. Each opening mints a new lease, verified against the store,
   with its own offer mailbox. Refresh and drop must compare the lease atomically so that a
   delayed request cannot mutate a replacement room.
3. **A store's clock must be the rendezvous' clock.** `expires` is stamped by `Rendezvous` and
   judged by the store.
4. **Expiry is filtered on read**, never only swept: on serverless nothing sweeps.
5. **The memory store is no store on serverless.** `api/index.ts` sets `requireSharedStore`, which
   answers 503 rather than accept a room the next request will not find.
6. **A `StoredRoom` holds what a list must not show** (`lock`, `private`). Only `publicView` leaves here.
7. **The secret appears in exactly one reply**: the `host` call that carried it or minted it.

## Rules

- **Zero runtime dependencies.** Validation is hand-rolled; the Redis client and the Postgres
  client (Neon's HTTP SQL endpoint) are one `fetch` each.
- **The server learns nothing about the game.** `data` is an opaque string map, and there are no members.
- **A password is checked here, not only by the host** (owner, 2026-12-15): the host's answer carries its
  address, so a check after it comes too late. `unlock` counts a try before it compares. A host that
  lists `locked` with no password checks it alone.
- **Nothing is relayed.** The day a route forwards game traffic, this has become a different
  service with a different bill.
- **Add a store → run it through `conformance()`** in `test/store.test.ts`. Postgres runs only
  with `NETSIGNAL_TEST_DATABASE_URL` set (a Neon branch); each case makes and drops its own tables.
- **Postgres expiry is the rendezvous' clock, passed as a parameter** — never SQL `now()` (trap 3).

## Commands

```bash
pnpm test        # store conformance ×2, router rules, client against a real server
pnpm serve       # node server/main.ts → http://localhost:9100
pnpm build       # dist/netsignal.mjs + dist/{router,server}.mjs + dist/types
pnpm run deploy  # dist/vercel/ → the Vercel project `@domgame-netkit/netsignal`, production
```
