# Lifecycle

1. The lobby settles the match. The host stamps a seed into its config; each machine builds its own
   config (only `controllerIndex` differs) and the `owners` list (`seatOwners`).
2. Construct a `MatchSession` and a `MatchRunner`; set `runner.session`, call `runner.wire(session)`
   and `session.onStart(() => runner.start())`.
3. On `session.onConfig(cfg)` — at once on the host, when `init` lands on a guest — build the
   simulation from `cfg`, set `runner.game`, put the view on screen, then `session.declareReady()`.
4. Every tick of a clock that keeps running when `requestAnimationFrame` is withheld, call
   `runner.advance(sample)` and draw unless it answers `'handshake'` or `'finished'`. Sounds and
   results go in the `present` hook; re-presentation after a hard jump in `onJump`.
5. Pause through `session.requestPause(frame)` / `requestResume()`; tell the runner with
   `pauseChanged(paused)` and stop calling `advance` while paused. Drop departed peers with
   `runner.dropPeer(id)` — on the host that also tells every machine and puts the match on one
   confirmed frame, so the departed seat goes idle on the same frame everywhere. On a host's
   departure try `session.migrateHost(successor)`, else end the match.
6. A machine whose network fails goes silent: `onConnection` says so after two seconds, the match
   waits, and `onPeerLost` ends the wait after `peerTimeoutMs` (12 s by default). Where the
   transport brings a player back (`P2pLobby`'s `resumeMs`), set `peerTimeoutMs` seven seconds
   longer: a browser takes five or six to notice, and only then does `resumeMs` start. Every input sent meanwhile arrives then, and the match goes on from the same
   frame with no jump. A machine that comes back after the match gave up on it is told so:
   `onPeerLost` with its own id. The match is over for it; take it out.
7. Leaving: `session.declareLeaving()`, then `runner.dispose()` (disposes the session) before the
   transport.
