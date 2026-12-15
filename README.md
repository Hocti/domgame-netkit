# netkit

Everything a browser or Electron game needs to play online, as separate npm packages in one
repository. No package here depends on a UI library, a renderer or a particular game.

| Package                                | What it does                                                                                             |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| [`netsignal`](netsignal)               | Room list + WebRTC signalling mailbox; runs serverless (Vercel) or as a node server                      |
| [`netlobby`](netlobby)                 | Lobby/room transport: WebSocket, WebRTC, loopback, plus a link-impairment engine                         |
| [`netlobby-steam`](netlobby-steam)     | netlobby over Steam lobbies, through [`steam_api`](https://github.com/Hocti/steam_api)'s Electron bridge |
| [`netdir`](netdir)                     | Directory a self-hosted room announces itself to                                                         |
| [`framesync`](framesync)               | Input packets, start barrier, pulse, checkpoints, auto delay                                             |
| [`rollback`](rollback)                 | Prediction, input/state history, rewind and resimulation                                                 |
| [`@hocti/netplay`](netplay)            | The match layer: `MatchSession`, `RollbackDriver`, `MatchRunner`, and the lab                            |
| [`modelstategame`](modelstategame)     | Deterministic game-state primitives and bounded history                                                  |
| [`state-presenter`](state-presenter)   | Reconciles immutable state into pooled view objects                                                      |
| [`rollback-testbed`](rollback-testbed) | Private: a tiny headless consumer of `rollback`, never published                                         |

Runtime dependencies between them are few: `@hocti/netplay` uses `framesync` and `rollback`;
`netlobby-steam` uses `netlobby` and the external `steam_api`.
Everything else stands alone, and the cross-package imports in tests are dev dependencies.

## Layout

The folder has no `package.json` of its own. It is developed inside the
[domgameonline](https://github.com/Hocti/domgameonline) pnpm workspace, whose glob `libs/*/*`
picks up each package here. Each package keeps its own README, AGENTS.md, docs and tests.

## License

MIT
