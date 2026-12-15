# Adapter checklist

Declare the exact capability vector. Copy outgoing/incoming bytes, enforce size caps, preserve
per-lane ordering, update snapshot before event, preserve leave reasons, and implement or explicitly
reject admin methods. Without `caps.passwords`, reject `createRoom({ password })` as `unsupported`
rather than open the room unlocked; without `caps.bans`, ignore `{ ban }` and still kick. Briefs
and details report `locked: false` unless the transport holds the password. Reliable traffic must not be lost/reordered; unreliable traffic may be.
Run the shared conformance suite unchanged and add native-bridge tests for adapter-specific limits.
