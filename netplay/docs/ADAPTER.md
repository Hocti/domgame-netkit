# Adapter checklist

A transport adapter must provide copied reliable bytes for control and bulk lanes, opaque peer ids,
stable membership snapshots, and explicit size caps. A simulation supplies deterministic
`processFrame`, synchronous silent `restore`, input/state codecs, and state/model hashes. A UI or
renderer remains outside this library and consumes only validated host commands or confirmed state.

Test malformed bytes, duplicate/stale terms, lost/reordered input, 0/0 lockstep, recovery replay,
late joins, timeouts, graceful transfer, and transport-selected crash migration.
