# Headless CLI room

Use a WebSocket `INetLobby` adapter for membership and bytes. Construct `HostAuthority` with a
plain JSON shared state, `StartBarrier` with JSON codecs, and `PulseSession` with an injected
monotonic clock. Omit `RollbackSession` for strict lockstep. Route stdin into intents; print
authority snapshots after each ordered command. No DOM package is required.
