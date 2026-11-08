# rollback-testbed

A deliberately tiny, headless consumer of `rollback`. It is not the template game and it
does not open a socket: a single ball moves horizontally to the right for exactly five simulation
frames, while one remote UDP-controlled paddle moves only up or down.

The test wire sends one UDP datagram per frame. Each datagram redundantly carries every command
seen so far, which makes delay, reordering and packet loss testable without giving the testbed a
real transport. `test/fiveFrameRollback.test.ts` exhaustively checks 360 delay/loss schedules for
both a hit and a miss, plus the unrecoverable-loss stall behaviour.

```bash
pnpm --filter @mono/rollback-testbed test
pnpm --filter @mono/rollback-testbed typecheck
```

`rollback` is imported by package name. This package has no dependency on the production game,
browser APIs, rendering, or network libraries.
