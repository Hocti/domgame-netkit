# The lab — a whole match on virtual time

`@domgame-netkit/netplay/lab` runs N machines in one process. Every machine is the real thing — a
`MatchSession`, a `MatchRunner`, your simulation — and only the wall clock and the wire between
machines are replaced. Ten minutes of a four-machine match over a 250 ms link with 15 % loss takes
well under a second and gives the same answer every run.

Use it for anything that needs two machines and a bad network to reproduce: a desync, a stall, a
tuning question. It is where a netcode change is tested before anybody opens two windows.

## Using it

```ts
import { MatchLab } from '@domgame-netkit/netplay/lab';
import { Impairer, PRESETS, Rng, VirtualClock } from '@domgame-netkit/netlobby';

const clock = new VirtualClock({ auto: false });
const lab = new MatchLab<MyConfig, MyState, MyInput>({
	game: myMatchGame,
	createSim: (config) => new MySimulation(config),
	config, // players: every human seat in machine order, then the CPU seats
	machines: [
		{ id: 'host', seats: 1, input: (seat, tick) => scripted(seat, tick) },
		{ id: 'guest', seats: 1, input: (seat, tick) => scripted(seat, tick), tickMs: 1000 / 144 },
	],
	clock,
	wire: new Impairer(clock, new Rng('seed-42'), PRESETS.bad),
	tuning: { inputDelay: 2, rollbackFrames: 8 },
});
lab.run(30_000); // thirty virtual seconds
const report = lab.report();
```

The clock and the wire are structural ports (`LabClock`, `LabWire`), so this library depends on no
transport. `@domgame-netkit/netlobby`'s `VirtualClock({ auto: false })` and `Impairer` fit them as they are, and an
`Impairer` takes per-direction overrides (`setLink`) for a link that is bad one way only.

`input(seat, tick)` is called once per frame that is about to run. A script is a pure function of
its arguments; a "player" reads `lab.machine(id).sim.fullState` — the frame that machine is being
shown, speculative ones included — and steers at it, so a misprediction changes the next input
exactly as it does in play.

## What a run checks, without being asked

| `report()` field                                           | Meaning                                                                                                                                         |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `divergences` (`state`)                                    | A frame two live machines both confirmed had different states.                                                                                  |
| `divergences` (`truth`)                                    | Every machine agreed, on a state the real inputs do not produce.                                                                                |
| `divergences` (`jump`)                                     | A machine took a hard jump onto a different frame or state than the match.                                                                      |
| `verifiedThrough` / `truthThrough`                         | The newest frame checked against every machine / against a replay of the inputs each machine committed. Truth stops at the first roster change. |
| `presentGaps`, `presentRepeats`                            | Confirmed frames that never reached `present`, or reached it twice.                                                                             |
| `stalls`, `longestStallMs`, `stuckReports`                 | How often the loop waited, the longest wait, and whether the stuck watchdog fired (`machine.stuckLog` holds the reports).                       |
| `rollbacks`, `resimulatedFrames`, `maxRollbackDepth`       | What prediction cost.                                                                                                                           |
| `predictionError`                                          | With an `error(shown, confirmed)` option: how far a frame as first shown sat from the frame as confirmed, in your game's units.                 |
| `jumps`, `resyncs`, `desyncReports`, `checkpointsRejected` | Every repair the protocol made, and every disagreement it reported.                                                                             |

A healthy run on a link the tuning covers has no divergence, no gap, no repeat, no stuck report and
no jump. A link slower than `delay + rollback + 1` frames runs the match in slow motion — the
frame counter falls behind the clock — which is the tuning's limit, not a fault.

## Making things happen

- `machine.hitch(ms)` — the loop is not called for a while (a GC pause).
- `machine.freeze()` / `thaw()` — a frozen tab: nothing runs, packets queue, timers stop.
- `lab.cut(a, b)` / `heal(a, b)` — the link goes dark: datagrams are lost, reliable packets wait.
- `lab.crash(id, noticeMs?)` — a machine vanishes; with `noticeMs` the others learn it from the
  room that much later, without it only the pulse can rule it gone.
- `lab.leave(id)` — a machine says it is leaving.
- `machine.session` / `machine.runner` are the real objects: pause, retune, load a state.

Spec options: `tickMs` (a display's refresh), `phaseMs` (when its loop first runs).

## Where the tests are

`test/lab.test.ts` covers the protocol with a neutral game (`test/labWorld.ts`). A game adds its
own with its real simulation — the lab is what finds a `restore` that leaves something behind, a
random draw that does not survive re-simulation, or a state that does not survive the wire.
