# `@domgame-netkit/netplay`

The match layer every deterministic game on this framework imports: `MatchSession` (protocol),
`RollbackDriver` (prediction), `MatchRunner` (frame loop). Depends on `@domgame-netkit/framesync` and `rollback`
only.

- **Knows no game.** Everything game-specific arrives through `MatchGame` (frame length, idle input,
  input/config/state codecs, `hashState`). Never name a particular game, screen or key binding here.
- **No global state, no template tooling.** Dev panels and logs subscribe through the optional
  `MatchObserver`; a game keeps its own "active session" registry if it needs one.
- **Never drives a clock.** `MatchRunner.advance` is called from the game's own tick source, which
  must keep running when `requestAnimationFrame` is withheld (domgame AGENTS.md rule 17).
- **Wire constants are protocol.** Everything in `src/tuning.ts` must match on every machine; change
  them as a protocol change, not a tweak.
- **Test a protocol change in the lab first** (`src/lab`, [docs/LAB.md](docs/LAB.md)): whole
  matches on virtual time over `@domgame-netkit/netlobby`'s impairment engine, with sync, truth and presentation
  checked on every frame. `test/lab.test.ts` is the scenario list; add the case that would have
  caught the bug. `@domgame-netkit/netlobby` is a dev dependency for those tests only — `src/` may not import it.
- **Input always goes reliably too** (domgame AGENTS.md rule 27). `MatchLink.unreliableOk` false means
  every packet goes reliably; true adds redundant datagrams in front of the same rows sent once
  reliably (`sendReliable`). A game's "UDP off" switch is `unreliableOk: false`. Its "rollback off"
  is `autoTuning.rollback: false` with `rollbackFrames: 0`. The auto delay is on unless
  `autoTuning.delay` is false. A scenario in the lab names its tuning and runs with the
  auto-tuner off, unless it passes `autoTuning`.
- **A resync repairs lost rows, not a lost network.** While a seated machine is silent the stuck
  watchdog stays quiet: a jump would not reach that machine, and its rows are only late.
- Tests use neutral games (`test/fixtures.ts`). End-to-end tests with a real game belong to that
  game. The template consumes `dist/` types: run `pnpm --filter @domgame-netkit/netplay build` after
  changing the public API.
