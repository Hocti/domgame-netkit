# Adapter checklist

State must be cloneable/serializable and deterministic across targets. Inputs are dense seat arrays.
Keep clock, transport, renderer, audio, and streamed randomness outside the state machine. Derive
randomness from seed/actor/frame/purpose. Browser callers import the root entry only; Node loaders
use `loader-node`. Test restore silence, old-state immutability, save/load, history bounds/branches,
and model merge rules.
