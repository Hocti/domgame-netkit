# `@domgame-netkit/modelstategame`

Frame-based game state: `newState = f(previousState, inputs)`, plus optional JSON model
loading/merging. Published as a standalone library; the original port deltas are listed below
and are all there to make it safe for rollback netcode and for a browser bundle.

## What is here

| File | |
| --- | --- |
| `src/StateGame.ts` | `StateGame` (the loop), `StateController` (the read side), `QuickSLStateController` (named save slots) |
| `src/FrameHistory.ts` | Bounded frame timeline for local dev inspection/replay; no clock, UI or network policy |
| `src/ModelLibrary.ts` | JSON model loading, inheritance (`extendCode`), file joining (`join`), `deepMerge` |
| `src/loader-node.ts` | **separate entry** — the node filesystem `FileSource` |
| `src/path.ts` | posix path helpers over model ids |
| `MERGE_RULES.md` | the merge behaviour table |

## The rules a subclass must keep

1. **`processFrameInner` returns a new state and never mutates the previous one.** A rollback
   buffer holds old frames by reference. Clone at the top and mutate the copy —
   `quantizeDeep(prev)` from `utils/state` clones and rounds floats in one pass.
2. **Inputs are a dense array indexed by seat**, not a `Record`. `Record` iteration order is a
   cross-machine divergence trap.
3. **No renderer, no audio, no clock, no `Math.random()` inside the state game.** Side effects
   leave through the state (an events array the presentation layer reads), never through a call.

## Changes from the original engine

- **`StateGame` no longer constrains its const type** to `constTypeBase`. It never reads
  `fullConst` — only the game's own `processFrameInner` does — so the constraint bought nothing
  and forced every model-free game (one whose constants are a TypeScript table) to carry a
  `modelIds` field. `constTypeBase` is still exported to intersect into a const type that *is*
  model-driven.
- `StateGame.addModel()` / `attachModel()` dropped with it: they were thin wrappers over
  `ModelLibrary` plus an emit, and a game that loads models can call `ModelLibrary` directly.
- `processFrame` / `processFrameInner` take `readonly UserInput[]` instead of
  `Record<string, UserInput>` (rule 2 above).
- Added `restore(state)`: synchronous, and **does not emit**. Rollback re-simulates a dozen
  frames inside one display frame — it can neither await nor let listeners redraw per frame.
  `stateJump()` stays async and loud, for save/load.
- `webdirlist` is gone. Directory listing is injected as a `FileSource`; the node implementation
  lives in the `loader-node` entry so `node:fs` can never reach a web bundle.
- `abstract frameUpdated()` removed — it was never called.
- **Bug fix:** element-wise merging two same-length arrays used to return an *object*
  (`{0: …, 1: …}`), because `deepMerge` spread the child into an object literal. The result is an
  array again, as `MERGE_RULES.md` always described.
- `QuickSLStateController.loadState()` returns whether a slot existed, and gained `hasState()`.
- `FrameHistory` stores cloned frame/state/input records, supports backward/forward seeking and
  explicit future truncation when a developer resumes from an inspected frame.
- Build is this repo's vite + `@mono/configs` (no rollup, no yarn).
