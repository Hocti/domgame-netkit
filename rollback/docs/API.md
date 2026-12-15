# API

`RollbackSession<S,I>` accepts a structural `Simulatable`, seat count, initial frame, idle input,
CPU-seat predicate, and rollback budget. Feed local/remote confirmed inputs with their exact frame,
then call `advance()`. It returns simulated state or `stalled`. `confirmedState`, `stateAt`, and
`earliestRetainedFrame` expose retained history. `setMaxRollbackFrames` changes the live budget;
`dropSeat` holds the last input; `recoverFrom` replaces a retained confirmed state and replays
buffered rows to the former tip. `stats` counts rollbacks, re-simulated frames, the deepest rewind,
and how many guesses were checked and wrong.

`checkRewind({ sim, inputs, hash, frames, depth? })` runs a simulation alone, rewinding and repeating
every frame, and returns the first `{ kind: 'diverged' | 'mutated', frame }` or null. Put it in the
game's own tests: it finds a desync before there is a second machine to have it with.
