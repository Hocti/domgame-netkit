# netlobby-steam

Renderer-side adapter from `steam_api`'s JSON-safe Electron IPC bridge to `INetLobby`.

This package is workspace-only because `steam_api` is the repository's private shell bridge.
It contains no game rules or screens, and browser builds cannot construct the adapter when the
Steam bridge is absent.
