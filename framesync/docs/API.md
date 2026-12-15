# API

- `StartBarrier<Config>` publishes/adopts one host config, reports loading progress, collects
  ready peers, and enters `running` only after the host start message.
- `PulseSession<State>` owns heartbeat, pairwise RTT probes/matrix, hash comparison, liveness,
  delay-first auto tuning, and scheduled tuning application.
- `CheckpointSession<State>` publishes, validates, compares, requests, and applies confirmed
  checkpoints. `prepare()` embeds the same checkpoint wire record in another reliable protocol,
  and refuses a state that does not survive its own encoding. Every checkpoint names its input
  `timeline`; a periodic one about another timeline is not compared.
- `encodeInputPacket` / `decodeInputPacket` pack fixed-width game input under a byte cap;
  `inputRedundancy` sizes the repeat window from the tuning and from `backlogFrames` — what the
  slowest receiver has not acknowledged.
- `encodeInputRelay` / `decodeInputRelay` add origin identity, the input timeline and ack
  watermarks while leaving the inner game packet opaque.
- `PulseSession.onContact(id, inContact)` reports a peer silent for `interruptedMs`, and heard again;
  `silentMs(id)` is how long, leaving out time this machine was itself not running. `probeMs` sets
  how often round trips are measured; one held up by an outage is not counted as latency.
- `PulseSession.announceGone(id)` is the host telling every machine a peer is out.
- `SessionClock` makes wall/monotonic time and timers injectable. Dispose barrier and pulse timers.

Peer-controlled decoders return `undefined`, `false`, or an explicit result; malformed bytes do not
partially mutate state. Game codecs may reject decoded values with `undefined`.
