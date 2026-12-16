# state-presenter

[![npm version](https://img.shields.io/npm/v/@domgame-netkit/state-presenter.svg?logo=npm)](https://www.npmjs.com/package/@domgame-netkit/state-presenter)

`reconcile()` turns immutable state objects plus current live/pooled view metadata into a pure
operation plan: `keep`, `retarget`, `hide`, `create`, or `destroy`. It never imports a renderer,
DOM, clock, game, or networking package.

Adapters execute the plan against Pixi, DOM, Canvas, or plain test objects. Same state id preserves
display identity; compatible pooled objects are reused before allocation; TTL and pool caps control
destruction.
