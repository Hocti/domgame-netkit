# Lifecycle

Construct from the simulation's current state. Insert inputs before each `advance`; the engine
predicts missing non-CPU seats only within budget. Late confirmed input triggers rewind and replay
on the next advance. Reserve irreversible presentation for `confirmedState`. After a hard timeline
jump create a new session. For checkpoint correction use `recoverFrom` while the frame is retained.
Zero rollback is strict lockstep.
