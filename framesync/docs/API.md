# API

- `StartBarrier<Config>` publishes/adopts one host config, reports loading progress, collects
  ready peers, and enters `running` only after the host start message.
- `PulseSession<State>` owns heartbeat, pairwise RTT probes/matrix, hash comparison, liveness,
  delay-first auto tuning, and scheduled tuning application.
- `CheckpointSession<State>` publishes, validates, compares, requests, and applies confirmed
  checkpoints. `prepare()` embeds the same checkpoint wire record in another reliable protocol.
- `encodeInputPacket` / `decodeInputPacket` pack fixed-width game input under a byte cap.
- `encodeInputRelay` / `decodeInputRelay` add origin identity and ack watermarks while leaving the
  inner game packet opaque.
- `SessionClock` makes wall/monotonic time and timers injectable. Dispose barrier and pulse timers.

Peer-controlled decoders return `undefined`, `false`, or an explicit result; malformed bytes do not
partially mutate state. Game codecs may reject decoded values with `undefined`.
