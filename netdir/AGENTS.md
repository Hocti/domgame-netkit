# netdir — agent notes

A room directory: hosts announce an address, players read the list, the directory carries no game
traffic. See [README.md](README.md) for the API and the design reasoning; this file is only the
things that will bite you.

## Layout

```
src/types.ts       the domain — RoomAnnounce, DirRoom, DirPolicy, DirError
src/protocol.ts    the wire: routes, request/response shapes, and all input validation
src/registry.ts    the rules — mint, verify, resolve the address, expire, cap. No I/O.
src/store.ts       DirStore + MemoryStore + KvStore. The serverless seam.
src/client.ts      RoomListing (host, owns the heartbeat) and listRooms (player)
server/router.ts   one request → one reply, no runtime attached. Every deployment wraps THIS.
server/create.ts   node:http + the control page
server/main.ts     the CLI, plus bun's own serve loop
api/index.ts       the Vercel handler over the same router
test/store.test.ts ONE conformance suite, run against every store
```

## Traps

1. **Node runs the CLI strip-only.** No parameter properties (`constructor(private x)`), no enums,
   and relative imports need explicit `.ts` extensions. Vitest uses esbuild and hides all of it —
   breakage only appears when `node server/main.ts` is run directly. **Every file reachable from
   `server/main.ts` must stay in that subset**, which is all of `src/` and all of `server/`.
   `rewriteRelativeImportExtensions` turns the `.ts` specifiers back into `.js` on emit. Same trap,
   same shape, as netlobby.
2. **A store's clock must be the registry's clock.** `expires` is stamped by `Registry` and judged
   by the store; a fake clock in a test starts nowhere near a real epoch, so a mismatch is not
   subtle, it is total — every room instantly expired or immortal. `Registry` passes its own clock
   into the default store it builds. Pass one to a store you construct yourself only if you are
   passing one to the registry too.
3. **`expires` must be filtered in `get`/`list`, not only in `sweep`.** On serverless there is no
   sweeper running at all, so a store that relied on one would serve dead rooms forever.
4. **The router returns `null` for a path it does not own**, so the caller can serve a page there.
   It is not "404" — that is what `/api/*` gets. Returning a 404 here would take the control page
   away from every runtime at once.
5. **`trustProxy` defaults to false and the default is the safe one.** `x-forwarded-for` is
   client-supplied; trusting it on a directly-exposed server lets anyone list a room at any address
   they like. `api/index.ts` sets it true because the platform's proxy is what terminates the
   connection there and always rewrites the header.
6. **Never let a secret into a response that is not an announce reply.** `publicView()` in
   `registry.ts` is the single place a `StoredRoom` becomes a listable row — that is where to look
   when asking "can a secret leak", and `test/router.test.ts` pins it.

## Rules

- **Zero runtime dependencies.** Someone must be able to drop this folder on a bare box and run
  `node server/main.ts`. That is also why the validation in `protocol.ts` is hand-rolled: forty
  lines beats a package that has to be installed before the server starts.
- **All rules live in `Registry`; all validation lives in `protocol.ts`.** If behaviour differs
  between the CLI and the Vercel deployment, that is a bug in one of the wrappers, not a feature —
  they share one router and one registry precisely so they cannot drift.
- **Add a store → run it through `conformance()` in `test/store.test.ts`.** Anything that suite
  checks is the contract; anything it does not check is where two stores will quietly disagree, and
  "works in the CLI, empty on Vercel" is the shape that bug takes.
- **The directory learns nothing about the game.** No members, no passwords, no rules, no lifecycle.
  `data` is an opaque string map, passed through and handed back verbatim. The day this package has
  a type named `Seat`, it has stopped being a noticeboard.
- **Nothing is authenticated except "this is my listing".** There is no account system and there is
  not going to be one.

## Commands

```bash
pnpm test        # 55 tests: registry, router, store conformance ×2, client against the real router
pnpm serve       # node server/main.ts            → http://localhost:9000
pnpm serve:bun   # bun
pnpm build       # dist/netdir.mjs + .iife.js + dist/{router,server}.{mjs,cjs} + dist/types
```

Smoke test without a game:

```bash
node server/main.ts --port 9123 --control &
curl -s -X POST 'http://127.0.0.1:9123/api/announce?v=1' -H 'content-type: application/json' \
  -d '{"game":"game-a","name":"r","hostName":"p","address":{"port":8787},"players":1,"maxPlayers":4}'
curl -s 'http://127.0.0.1:9123/api/rooms?v=1&game=game-a'
```
