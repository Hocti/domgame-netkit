# Adapter checklist

A simulation must expose immutable snapshots, deterministic `processFrame`, and synchronous silent
`restore`. Quantize state and input before the engine sees them. `checkRewind` tests
exactly this, on one machine. The caller maps roster seats,
delivers decoded input, chooses prediction and budget, and retains transport rows at least through
`earliestRetainedFrame`. Test on-time equivalence, wrong/right predictions, gaps, CPU/dropped seats,
budget changes, eviction, checkpoint replay, and `maxRollbackFrames = 0`.
