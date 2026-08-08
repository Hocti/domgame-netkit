# Steam rollback

Use the workspace `netlobby-steam` adapter, a mesh roster, `framesync` input envelopes, and a
`RollbackSession`. Keep the Steam SDK in the Electron main process. Before graceful host leave,
proposal/ack the next term, transfer lobby ownership, publish a migration checkpoint, then leave.
Hardware verification requires two real Steam clients; mocks validate only the IPC contract.
