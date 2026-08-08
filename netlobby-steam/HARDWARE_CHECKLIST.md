# Two-client Steam acceptance

Node/IPC mocks do not complete this checklist. Use two logged-in Steam accounts on separate client
machines with the same packaged build and App ID.

1. Client A creates a public and a friends-only room; client B lists/joins each allowed room.
2. Send reliable control/bulk traffic both ways and verify ordering under a large bulk transfer.
3. Send per-frame unreliable input both ways and confirm the 1199-byte cap and native RTT display.
4. Open A's Steam invite overlay, accept on B, and verify the queued join request survives renderer startup.
5. Graceful transfer: A proposes B, B acknowledges, Steam ownership changes, the session term
   increments, a migration checkpoint lands, then A leaves without ending the match.
6. Crash migration: terminate A without leaving; confirm Steam selects B, old-term commands are
   rejected, B publishes a confirmed migration checkpoint, and remaining peers continue.
7. Repeat steps 5–6 while paused and during a lossy/late-input match; no dead peer may remain in a
   ready, pause, or frame barrier.

Record build commit, Steamworks SDK/runtime version, both OS versions, timestamps, and logs for any
failure before marking P7 complete in the separation plan and `PROGRESS.md`.
