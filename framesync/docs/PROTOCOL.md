# Protocol

All JSON protocols use an explicit `t` discriminator and reject missing, non-finite, negative, or
out-of-range fields before mutation. The start barrier carries init/config, loading progress,
ready, and start. Pulse carries sequence, effective frame, tuning, state hash, and the host's
pairwise RTT matrix; beat/probe/reply messages update liveness and pairwise samples.

The binary input packet is game-codec data only: head frame, frame count, slot count/indices, then
fixed-width rows oldest-first. Its outer relay envelope adds a version, origin peer index, the
input timeline (one byte; a packet from before a hard jump is dropped) and ack watermarks — the
newest frame the origin holds contiguously for each peer. A sender repeats every frame its slowest
receiver has not acknowledged, bounded by the transport's unreliable byte cap.

Checkpoint JSON carries reason, frame, codec state, state/model hashes, roster term, input
timeline, watermarks, and tuning. A checkpoint that moves the match starts a new timeline and names
it; a periodic one about another timeline is ignored. Guests trust checkpoints only from the current host and only when term,
model hash, and recomputed state hash match. Recovery requests are rate-limited. Input is
untrusted per-packet data; room/UI commands never share its lane.
