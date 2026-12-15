# API

`INetLobby` exposes identity, immutable capability declaration, room snapshots, room/member
metadata, host operations, copied byte sends, invite, and typed events. `LoopbackHub` supplies a
deterministic in-process adapter and impairment engine. `WsLobby` supplies relay WebSocket with an
optional WebRTC fast lane. Server entry points create/close the relay without forcing a CLI.
`P2pLobby` needs no relay: the host's page runs `ServerHub`, players reach it over WebRTC data
channels, and an injected `Rendezvous` (room list + one offer/answer exchange; `@domgame-netkit/netsignal`'s
`SignalClient`) is the only server. There the host leaving closes the room, unless
it first awaits `transferHost(id)`: that moves the room (members and their data, password, bans) to
the other member's page under the same room id, or rejects with nothing changed: `peer_unreachable`
with `peer` naming who the next host cannot reach, `no_answer`, `no_such_peer` (they left). Members
see one `hostChanged` and no leave or join. Do it between matches: messages sent while the members
move may be lost.

`createRoom({ visibility: 'private' })` keeps a room off every list; `joinRoom(id)` still enters it.
`visibility` reads it back for the room this machine runs, else null. (`'friends'` is treated as private.)

`P2pLobbyOpts.rendezvous` is optional. Without it `caps.listRooms` is false and rooms are entered by
invite: `createInvite()` → `{ code, cancel }`, `answerInvite(text)` → `{ code, hostName, joined }`,
`acceptReply(text)` → `{ name }`. `text` may be a whole link or a bare code. `game` tags an invite
with the game and version it is for. Helpers: `inviteLink`, `inviteInLink`, `decodeInvite`,
`turnIceServer`, `probeTurn`.

Refusals of a join: `peer_unreachable` (no path: a TURN server gets round it), `no_answer` (the host
never replied, nothing is known about the path), `bad_invite`, `wrong_game`, `invite_used`,
`cancelled` (called off here: say nothing to the player).

`caps.passwords` / `caps.bans` say whether the transport itself keeps a room's join password
(`createRoom({ password })`, `joinRoom(id, { password })`, refusal `wrong_password`, visible only as
`RoomBrief.locked`; `too_many_tries` after too many wrong ones, where guesses are limited) and enforces `kick(id, reason, { ban: true })` across reconnects (refusal
`banned`, keyed on `WsLobbyOpts.identityToken`). Where false, the game keeps its own in room data.

Snapshot state is updated before its corresponding event. Methods reject `NetError`; asynchronous
transport errors arrive through `error`. Call `dispose` after leaving or abandoning a lobby.
