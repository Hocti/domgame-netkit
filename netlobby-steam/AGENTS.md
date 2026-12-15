# `netlobby-steam`

Workspace-only renderer adapter from the `steam_api` JSON IPC bridge to the standalone
`netlobby` contract. Native Steam FFI remains in the Electron main process. Keep game rules,
screens, frame protocol, and shell policy out of this package.
