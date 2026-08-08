# Lifecycle

Create components after the authoritative active roster is locked. The host publishes config;
each peer reports loading and calls `declareReady`; simulate only after `StartBarrier.stage` is
`running`. During play advance/tick `PulseSession`, send input packets on the unreliable lane, and
publish older confirmed checkpoints periodically on reliable bulk. On mismatch, the guest requests
a rate-limited recovery, restores it, and re-simulates retained inputs. Pause, load, and migration
use the same checkpoint record but are hard timeline changes. Drop peers immediately from all
barriers. Dispose timers before closing the transport.
