# Pixi pool

Represent each active effect as `{ id, type, ...state }` and each Pixi object as a `displayId`.
Execute `keep/retarget` by clearing and redrawing from current state, `hide` by setting invisible and
pooling, `create` by allocating only when no compatible object exists, and `destroy` by calling the
Pixi object's destroy method. The multiplayer template's explosion presenter is the repository example.
