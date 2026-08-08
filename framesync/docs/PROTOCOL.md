# Protocol

All JSON protocols use an explicit `t` discriminator and reject missing, non-finite, negative, or
out-of-range fields before mutation. The start barrier carries init/config, loading progress,
ready, and start. Pulse carries sequence, effective frame, tuning, state hash, and the host's
pairwise RTT matrix; beat/probe/reply messages update liveness and pairwise samples.

The binary input packet is game-codec data only: head frame, frame count, slot count/indices, then
fixed-width rows oldest-first. Its outer relay envelope adds a version, origin peer index, and ack
watermarks. Dynamic redundancy is bounded by the transport's unreliable byte cap.

Checkpoint JSON carries reason, frame, codec state, state/model hashes, roster term, input
watermarks, and tuning. Guests trust checkpoints only from the current host and only when term,
model hash, and recomputed state hash match. Recovery requests are rate-limited. Input is
untrusted per-packet data; room/UI commands never share its lane.
