# API

`composeNetplay(components)` returns `NetplayRuntime`. Components are a `HostReplica`,
`StartBarrier`, `PulseSession`, `CheckpointSession`, and optional `RollbackSession`.

- `ready()` declares local loading complete.
- `reportLoading(progress)` reports a finite `0..1` loading value through the start barrier.
- `receiveControl(from, bytes)` tries the start decoder, then the pulse decoder.
- `receiveBulk(from, bytes)` validates and applies checkpoint traffic.
- `tick(frame?)` advances the pulse frame and liveness/tuning work.
- `dispose()` disposes start and pulse timers. Transport and simulation lifetime remain caller-owned.

The `host`, `rollback`, and complete `components` references remain available; the façade never
hides lower-level APIs or catches their programmer errors.
