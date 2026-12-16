# domgame-netkit

Everything a browser or Electron game needs to play online, as separate npm packages in one
repository, published under the `@domgame-netkit/` npm scope. No package here depends on a UI library, a renderer or a particular game.

| Package                                              | npm                                                                                                                                                        | What it does                                                                        |
| ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| [`@domgame-netkit/netsignal`](netsignal)             | [![npm version](https://img.shields.io/npm/v/@domgame-netkit/netsignal.svg?logo=npm)](https://www.npmjs.com/package/@domgame-netkit/netsignal)             | Room list + WebRTC signalling mailbox; runs serverless (Vercel) or as a node server |
| [`@domgame-netkit/netlobby`](netlobby)               | [![npm version](https://img.shields.io/npm/v/@domgame-netkit/netlobby.svg?logo=npm)](https://www.npmjs.com/package/@domgame-netkit/netlobby)               | Lobby/room transport: WebSocket, WebRTC, loopback, plus a link-impairment engine    |
| [`@domgame-netkit/netdir`](netdir)                   | [![npm version](https://img.shields.io/npm/v/@domgame-netkit/netdir.svg?logo=npm)](https://www.npmjs.com/package/@domgame-netkit/netdir)                   | Directory a self-hosted room announces itself to                                    |
| [`@domgame-netkit/framesync`](framesync)             | [![npm version](https://img.shields.io/npm/v/@domgame-netkit/framesync.svg?logo=npm)](https://www.npmjs.com/package/@domgame-netkit/framesync)             | Input packets, start barrier, pulse, checkpoints, auto delay                        |
| [`@domgame-netkit/rollback`](rollback)               | [![npm version](https://img.shields.io/npm/v/@domgame-netkit/rollback.svg?logo=npm)](https://www.npmjs.com/package/@domgame-netkit/rollback)               | Prediction, input/state history, rewind and resimulation                            |
| [`@domgame-netkit/netplay`](netplay)                 | [![npm version](https://img.shields.io/npm/v/@domgame-netkit/netplay.svg?logo=npm)](https://www.npmjs.com/package/@domgame-netkit/netplay)                 | The match layer: `MatchSession`, `RollbackDriver`, `MatchRunner`, and the lab       |
| [`@domgame-netkit/modelstategame`](modelstategame)   | [![npm version](https://img.shields.io/npm/v/@domgame-netkit/modelstategame.svg?logo=npm)](https://www.npmjs.com/package/@domgame-netkit/modelstategame)   | Deterministic game-state primitives and bounded history                             |
| [`@domgame-netkit/state-presenter`](state-presenter) | [![npm version](https://img.shields.io/npm/v/@domgame-netkit/state-presenter.svg?logo=npm)](https://www.npmjs.com/package/@domgame-netkit/state-presenter) | Reconciles immutable state into pooled view objects                                 |
| [`rollback-testbed`](rollback-testbed)               | —                                                                                                                                                          | Private: a tiny headless consumer of `@domgame-netkit/rollback`, never published    |

Runtime dependencies between them are few: `netplay` uses `framesync` and `rollback`.
Everything else stands alone, and the cross-package imports in tests are dev dependencies.

Part of the **domgame** family: [domgame](https://github.com/Hocti/domgame) (the workspace and
template games), [domgameui](https://github.com/Hocti/domgameui) and its kit, and this netcode repo.

The Steam lobby adapter is not here: it needs the workspace's Electron bridge, so it lives in
[domgame's `packages/netlobby_steam`](https://github.com/Hocti/domgame/tree/main/packages/netlobby_steam).

## Install

```bash
npm install @domgame-netkit/netlobby @domgame-netkit/netplay   # whichever packages you need
```

## Layout

The folder has no `package.json` of its own. It is developed inside the
[domgame](https://github.com/Hocti/domgame) pnpm workspace, whose glob `libs/*/*`
picks up each package here. Each package keeps its own README, AGENTS.md, docs and tests.

## License

MIT
