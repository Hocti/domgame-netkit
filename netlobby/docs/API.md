# API

`INetLobby` exposes identity, immutable capability declaration, room snapshots, room/member
metadata, host operations, copied byte sends, invite, and typed events. `LoopbackHub` supplies a
deterministic in-process adapter and impairment engine. `WsLobby` supplies relay WebSocket with an
optional WebRTC fast lane. Server entry points create/close the relay without forcing a CLI.
`P2pLobby` needs no relay: the host's page runs `ServerHub`, players reach it over WebRTC data
channels, and an injected `Rendezvous` (room list + one offer/answer exchange; `@domgame-netkit/netsignal`'s
`SignalClient`) is the only server. There the host leaving closes the room, and `transferHost`
rejects `unsupported`.

`caps.passwords` / `caps.bans` say whether the transport itself keeps a room's join password
(`createRoom({ password })`, `joinRoom(id, { password })`, refusal `wrong_password`, visible only as
`RoomBrief.locked`) and enforces `kick(id, reason, { ban: true })` across reconnects (refusal
`banned`, keyed on `WsLobbyOpts.identityToken`). Where false, the game keeps its own in room data.

Snapshot state is updated before its corresponding event. Methods reject `NetError`; asynchronous
transport errors arrive through `error`. Call `dispose` after leaving or abandoning a lobby.
