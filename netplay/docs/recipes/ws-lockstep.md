# WebSocket lockstep

Use the reliable WebSocket adapter for both lanes but keep input under the advertised unreliable
byte cap. Configure delay and rollback to zero for strict lockstep, or a positive delay with zero
rollback. Feed only fixed-width game input into the input packet codec. UI and room metadata never
belong in input packets.
