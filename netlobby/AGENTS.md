# netlobby — agent notes

Transport-agnostic lobby + P2P messaging. See [README.md](README.md) for the API and the design
reasoning; this file is only the things that will bite you.

## Layout

```
src/types.ts        INetLobby, NetCaps, events, errors — the contract
src/rooms.ts        RoomDirectory — room rules, shared by BOTH transports
src/baseLobby.ts    view + emitter + the snapshot-before-events ordering rule
src/impair.ts       network simulation (per directed link, seeded)
src/rtc/mesh.ts     the fast lane: one unreliable datachannel per peer, signalling injected
src/clock.ts        VirtualClock (tests) and RealClock (server), behind one Clock interface
src/loopback/       in-process adapter
src/ws/             wire protocol + WsLobby client (relay, plus the optional RTC fast lane)
src/hub/            ServerHub (the room server over any message socket) + WsLike. No node in it:
                    a browser runs it too
src/p2p/            P2pLobby — the host's page runs the hub, players reach it over data channels;
                    pipe.ts frames messages over a channel, counted so they survive a new one;
                    line.ts is one player's connection across the channels that carry it;
                    sockets.ts adapts a pipe (and an in-page pair) to both ends;
                    invite.ts is the handshake as text, for players who carry it themselves;
                    handover.ts hands the room to another member's page
src/rtc/path.ts     how a peer is reached: direct or relayed, and the browser's RTT
src/rtc/turn.ts     a player's own TURN server: its ICE entry, and whether it answers
server/             create.ts is the server as a library; main.ts is the CLI over it
                    wsframe (node) | bunws (bun) | control.html
test/conformance.ts ONE suite, run against every adapter
```

## Traps

1. **Node runs `.ts` strip-only.** No parameter properties (`constructor(private x)`), no enums,
   and relative imports need explicit `.ts` extensions. Vitest uses esbuild and hides all of it —
   breakage only appears when a file is run directly. **Every file reachable from
   `server/main.ts` must stay in that subset.** `rewriteRelativeImportExtensions` in the
   tsconfigs turns the `.ts` specifiers back into `.js` on emit.
2. **Bun's `node:http` does not flush raw writes on an upgraded socket.** The handshake looks
   like it succeeded and then nothing arrives. That is why there are two socket backends behind
   `WsLike` (`src/hub/conn.ts`) instead of one.
3. **Ordering must be structural, not timing-based.** The reliable path keeps a per-link queue and
   each timer delivers _through its own item_. Computing monotonic arrival times and handing them
   to `setTimeout` looks equivalent and is not: a real clock drifts between the calculation and
   the call, so a later packet can get a shorter delay and overtake.
4. **Size limits follow the mode the caller asked for**, even where the transport upgrades
   unreliable → reliable. A budget you can only exceed in production is no budget.
5. **`send()` copies its payload.** The interface promises callers may reuse one scratch buffer
   every frame; a delayed packet holding a live view would deliver whatever was written next.
6. **There is no ordering between `reliable` and `unreliable`.** They are two lanes. With the RTC
   fast lane on, the unreliable one skips the server, so a packet sent second routinely arrives
   first — by a whole hop. The conformance suite used to assert the opposite; it was asserting an
   accident of the single-socket adapters.
7. **A broadcast must not go down both wires.** `send('all', …)` addresses each peer individually
   once a mesh exists, or every direct peer receives every input twice — harmless-looking in a
   chat log, a desync in a rollback netcode.
8. **`caps.unreliable` follows the _request_, not the connection.** True as soon as `rtc` is asked
   for, because caps are read once and links change during a match. `caps.topology` stays
   `'relay'`: a partial mesh is not a mesh.
9. **A hub in a page must never wait on a timer to deliver.** A hidden tab's timers run once a
   second, so `RealClock.at(0, …)` is a microtask, not `setTimeout(0)`. Anything added to the
   hub's delivery path keeps to that, or a host who alt-tabs holds every packet they relay.
10. **A data channel does not say when its far end dies.** Measured in Chrome: closing a tab or
    navigating away sends nothing. The far end goes `disconnected` after 5–6 s and `failed` 10 s
    later, **with the channel still `open`**. So `P2pLobby` closes its connections on `pagehide`,
    which the far end hears at once, and `Line` gives up on `disconnected` after a grace.
11. **A guest who waits for its reply to be carried back must keep sending.** Chrome gives up on the
    host's addresses after about 18 s, and a router closes the hole with it. Adding the same
    candidate again does nothing: only one with a **new foundation** is tried afresh, which is
    what `candidateLines(d, round)` is for (`P2pLobby.knock`).
12. **`peer_unreachable` is the code that tells a player to get a TURN server.** Anything that is
    not a missing path (no answer, a refusal, a cancelled join) must have its own code.
13. **A handover changes nothing until it is known to work.** The next host connects to every member
    through the old room first; only then does the room move, in one step (`p2p/handover.ts`). Two
    orderings hold it together: the next host runs the room _before_ it tells anyone to come over,
    and the old host keeps its hub until everyone has gone. `restore` keeps a place for each member,
    so nobody sees a leave or a join. The listing goes with the room: the old host `release`s it, the
    next one `adopt`s it, and the room's id, which players have shared as a link, stays good.

14. **Silence and a close are different things.** A closed channel is a player who left; a silent one
    is a network that failed, and only that is worth resuming (`p2p/line.ts`). The exception is a
    channel closed while its replacement is on the way: the far end changed over first.
15. **Anything that judges a guest by their first connection is wrong once there can be a second.**
    Timers and lookups go through `Line`, never through the `pc` and `channel` a link began with.

## Rules

- **Zero runtime dependencies.** An adapter for a new transport should depend on this and nothing
  else, and the dev server should run on a bare machine with no install.
- **Never `Math.random()` in the impairment path** — every random decision comes from the seeded
  `Rng`, so a bad case is replayable from its seed.
- **Room rules live only in `RoomDirectory`.** If a behaviour differs between loopback and the
  WebSocket server, that is a bug in one of the transports, not a feature.
- **A room password reaches nobody who could show it.** The rendezvous and the next host
  get it, to ask for it themselves. Nobody else does: not into `view()`/`brief()` (they say
  `locked`), not into an event, not into an error message, not into `ServerHub.snapshot()` (the
  control page is a client too). `test/ws.test.ts` reads every raw frame to hold that line.
- **A ban is keyed on `DirPeer.banKey`, never on the peer id alone.** On WebSocket every
  connection is a new id; the key is the client's `identityToken` (namespaced `k:`), or the
  connection (`c:`) when it sent none. The token is never echoed to anyone, so it cannot be read
  off a member list and worn by someone else. Not by remote address — see `NetCaps.bans` for why.
- **An adapter without `caps.passwords` refuses a password** (`unsupported`) rather than opening
  the room unlocked. Without `caps.bans` it ignores `{ ban }` and still kicks.
- **Add an adapter → write a `Harness` and run `runConformance`.** Anything the suite checks is
  the contract; anything it does not check is where two adapters will quietly disagree.
- **A direct path that cannot exist is not an error.** No TURN server ships here, so the pairs
  behind a symmetric NAT are _expected_ to fall back to the relay. Nothing about that reaches the
  game — not an `error` event, not a cap change. `test/rtc.test.ts` asserts the silence.
- **`test/fakeRtc.ts`, not a real `RTCPeerConnection`.** The suite runs headless in node. What the
  fake is for is `block()` (this pair never connects), `cut()` (an open channel dies) and
  `stall()` / `heal()` (it goes silent, and comes back), because a happy-path mock would never
  produce them and a player will.

## Commands

```bash
pnpm test            # conformance ×7 worlds, rtc fallback, p2p, resuming, impairment, framing, clock
pnpm serve           # dev server (node)      → http://localhost:8787/ control page
pnpm serve:bun       # dev server (bun)
pnpm build           # dist/netlobby.mjs + .iife.js + dist/server.{mjs,cjs} + dist/types
```
