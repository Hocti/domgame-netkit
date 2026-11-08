# Headless CLI room

Wrap a WebSocket `INetLobby` adapter as a `MatchLink`, build a `MatchSession` and a `MatchRunner`,
and drive the runner from any steady timer — a Node process is not throttled the way a background
tab is. Keep the rollback budget at zero for strict lockstep. Route stdin into the runner's
`sample` callback and print `runner.game.fullState` from `present`. No DOM package is required —
`examples/cli.ts` is the same shape over an in-memory link.
