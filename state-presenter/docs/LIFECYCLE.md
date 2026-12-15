# Lifecycle

On each presented state, describe currently live and pooled adapter objects and call `reconcile`.
Execute operations in order: update kept views, retarget compatible objects, allocate creates,
hide removed views into the pool, and destroy evictions. Persist resulting live/pool metadata for
the next call. At game end destroy all adapter objects directly.
