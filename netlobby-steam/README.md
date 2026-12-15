# netlobby-steam

Renderer-side adapter from `steam_api`'s JSON-safe Electron IPC bridge to `INetLobby`.

It depends on [`steam_api`](https://github.com/Hocti/domgame-steam-api) for the bridge's types. It
contains no game rules or screens, and browser builds cannot construct the adapter when the Steam
bridge is absent.
