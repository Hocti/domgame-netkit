# WebSocket lockstep

Use the reliable WebSocket adapter for every channel (`unreliableOk: false`) but keep input under
the advertised unreliable byte cap — `MatchSession` then sends two redundant frames per packet
instead of eight. Configure delay and rollback to zero for strict lockstep, or a positive delay
with zero rollback. Feed only fixed-width game input through `MatchGame.inputCodec`; UI and room
metadata never belong in input packets.
