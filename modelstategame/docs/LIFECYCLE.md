# Lifecycle

Load immutable constants/models, construct the game, and install initial state before processing
frames. Each frame returns a new state; never mutate a retained prior snapshot. Presentation reads
state after transition. Rollback calls silent `restore` and replays frames synchronously. Dev
history can branch by recording an older/equal frame, which truncates its former future. Clear
history when changing match identity or incompatible models.
