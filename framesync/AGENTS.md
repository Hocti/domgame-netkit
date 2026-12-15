# `@domgame-netkit/framesync`

Transport-agnostic protocol building blocks for deterministic frame simulations.

## Boundary

- This library may depend only on external packages or other independently reusable libraries
  under `libs/`.
- It must not import a game, `packages/`, DOM UI, a renderer, a shell, Electron or Steam.
- Game-specific input and state shapes enter through codecs and structural interfaces.
- Wire decoders reject malformed data atomically. They do not throw on peer-controlled bytes.
- Public signatures use `number`, never workspace ambient numeric aliases.

## Current surface

`src/inputPacket.ts` owns the generic redundant input packet envelope and byte-budget calculation.
The caller owns the fixed-width encoding of one input value and all roster/seat authority checks.

Run `pnpm test`, `pnpm typecheck` and `pnpm build` inside this directory before publishing.
