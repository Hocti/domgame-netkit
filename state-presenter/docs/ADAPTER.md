# Adapter checklist

Choose stable state ids and compatibility types. Keep renderer objects out of state. Adapter
`retarget` must reset every property that belonged to the previous state id; `hide` removes input
and visibility; `destroy` releases resources. Test identity preservation, reuse before allocation,
type mismatch, rollback disappearance/reappearance, TTL, cap eviction, and final cleanup.
