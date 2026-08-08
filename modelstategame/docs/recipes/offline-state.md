# Offline state game

Subclass `StateGame`, install constants and frame-zero state, and drive `processFrame` from a fixed
timestep. Record returned snapshots in a 300-entry `FrameHistory`. Rendering and audio consume the
returned state but never mutate it. This recipe needs no room, host, or network package.
