# Lifecycle

Construct one adapter and call `init`. List/create/join at most one room, observe its current
snapshot plus events, exchange bytes within caps, then leave and dispose. The host alone mutates
room data/joinability/admin state. Transfer ownership before graceful host leave. A transport may
auto-migrate after crash and emits `hostChanged`; higher layers establish their next authority term.
