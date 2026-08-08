# API

`INetLobby` exposes identity, immutable capability declaration, room snapshots, room/member
metadata, host operations, copied byte sends, invite, and typed events. `LoopbackHub` supplies a
deterministic in-process adapter and impairment engine. `WsLobby` supplies relay WebSocket with an
optional WebRTC fast lane. Server entry points create/close the relay without forcing a CLI.

Snapshot state is updated before its corresponding event. Methods reject `NetError`; asynchronous
transport errors arrive through `error`. Call `dispose` after leaving or abandoning a lobby.
