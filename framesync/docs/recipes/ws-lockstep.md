# WebSocket lockstep

Map control and checkpoint traffic to separate reliable channels. Keep input in the unreliable
protocol and obey its advertised datagram cap even when WebSocket upgrades it to reliable
delivery. Set both delay and rollback to zero for strict lockstep, or keep rollback zero and add
delay. Only simulate a frame once every active seat's input row is complete.
