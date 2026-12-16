# Steam rollback

Use an `INetLobby` over Steam lobbies (domgame's
[`packages/netlobby_steam`](https://github.com/Hocti/domgame/tree/main/packages/netlobby_steam)) as the `MatchLink` (mesh topology, datagrams). Keep the
Steam SDK in the Electron main process. Start with a non-zero `initialTuning.rollbackFrames`, or let
the host's pulse raise it; `MatchRunner` arms `RollbackDriver` the first frame it is above zero.
For a host leaving, the transport picks a successor and the game calls `session.migrateHost(id)`.
Hardware verification requires two real Steam clients; mocks validate only the IPC contract.
