# netsignal — agent notes

A room list plus a WebRTC offer/answer mailbox over HTTP. [README.md](README.md) has the protocol
and the deployment; this file is what will bite you.

## Layout

```
src/types.ts        RoomInfo, Offer, Answer, SignalPolicy, SignalError
src/protocol.ts     routes, request/response shapes, all input validation
src/rendezvous.ts   the rules: ownership, expiry, mailbox limits. No I/O but the store.
src/store.ts        SignalStore + MemoryStore + RedisStore (+ upstashCall)
src/client.ts       SignalClient (list / host / join) and Hosting (heartbeat + offer collection)
server/router.ts    one request → one reply, no runtime attached. Every deployment wraps THIS.
server/create.ts    node:http        server/main.ts   the CLI
api/index.ts        the serverless handler (GET / POST / OPTIONS exports)
scripts/vercel-output.mjs   bundles api/index.ts into dist/vercel/ for `vercel deploy`
test/store.test.ts  ONE conformance suite, run against every store
```

## Traps

1. **Node runs the CLI strip-only.** No parameter properties, no enums, relative imports with an
   explicit `.ts`. Everything reachable from `server/main.ts` stays in that subset.
2. **A room's id is a hash of its secret** (`roomIdOf`). That is what lets a host's poll cost one
   store command: ownership needs no read. Do not add a code path that trusts an id a caller sent
   alongside a secret.
3. **A store's clock must be the rendezvous' clock.** `expires` is stamped by `Rendezvous` and
   judged by the store.
4. **Expiry is filtered on read**, never only swept: on serverless nothing sweeps.
5. **The memory store is no store on serverless.** `api/index.ts` sets `requireSharedStore`, which
   answers 503 rather than accept a room the next request will not find.
6. **The secret appears in exactly one reply**: the `host` call that carried it or minted it.

## Rules

- **Zero runtime dependencies.** Validation is hand-rolled; the Redis client is one `fetch`.
- **The server learns nothing about the game.** `data` is an opaque string map. No members, no
  passwords: a locked room is a flag, and the host checks the password itself.
- **Nothing is relayed.** The day a route forwards game traffic, this has become a different
  service with a different bill.
- **Add a store → run it through `conformance()`** in `test/store.test.ts`.

## Commands

```bash
pnpm test        # store conformance ×2, router rules, client against a real server
pnpm serve       # node server/main.ts → http://localhost:9100
pnpm build       # dist/netsignal.mjs + dist/{router,server}.mjs + dist/types
pnpm run deploy  # dist/vercel/ → the Vercel project `netsignal`, production
```
