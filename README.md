# domgame-netkit

Everything a browser or Electron game needs to play online, as separate npm packages in one
repository, published under the `@domgame-netkit/` npm scope. No package here depends on a UI library, a renderer or a particular game.

| Package                                              | What it does                                                                                                     |
| ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| [`@domgame-netkit/netsignal`](netsignal)             | Room list + WebRTC signalling mailbox; runs serverless (Vercel) or as a node server                              |
| [`@domgame-netkit/netlobby`](netlobby)               | Lobby/room transport: WebSocket, WebRTC, loopback, plus a link-impairment engine                                 |
| [`@domgame-netkit/netlobby-steam`](netlobby-steam)   | netlobby over Steam lobbies, through [`steam_api`](https://github.com/Hocti/domgame-steam-api)'s Electron bridge |
| [`@domgame-netkit/netdir`](netdir)                   | Directory a self-hosted room announces itself to                                                                 |
| [`@domgame-netkit/framesync`](framesync)             | Input packets, start barrier, pulse, checkpoints, auto delay                                                     |
| [`@domgame-netkit/rollback`](rollback)               | Prediction, input/state history, rewind and resimulation                                                         |
| [`@domgame-netkit/netplay`](netplay)                 | The match layer: `MatchSession`, `RollbackDriver`, `MatchRunner`, and the lab                                    |
| [`@domgame-netkit/modelstategame`](modelstategame)   | Deterministic game-state primitives and bounded history                                                          |
| [`@domgame-netkit/state-presenter`](state-presenter) | Reconciles immutable state into pooled view objects                                                              |
| [`rollback-testbed`](rollback-testbed)               | Private: a tiny headless consumer of `@domgame-netkit/rollback`, never published                                 |

Runtime dependencies between them are few: `netplay` uses `framesync` and `rollback`;
`netlobby-steam` uses `netlobby` and the external `steam_api`.
Everything else stands alone, and the cross-package imports in tests are dev dependencies.

Part of the **domgame** family: [domgame](https://github.com/Hocti/domgame) (the workspace and
template games), [domgameui](https://github.com/Hocti/domgameui) and its kit, and this netcode repo.

## Layout

The folder has no `package.json` of its own. It is developed inside the
[domgame](https://github.com/Hocti/domgame) pnpm workspace, whose glob `libs/*/*`
picks up each package here. Each package keeps its own README, AGENTS.md, docs and tests.

## License

MIT
