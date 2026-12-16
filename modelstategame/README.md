# modelstategame

[![npm version](https://img.shields.io/npm/v/@domgame-netkit/modelstategame.svg?logo=npm)](https://www.npmjs.com/package/@domgame-netkit/modelstategame)

Small deterministic game-state primitives with optional immutable model loading and a bounded
frame history. The browser-safe root export has no filesystem dependency; Node.js model loading
is available from `@domgame-netkit/modelstategame/loader-node`.

```ts
import { FrameHistory, StateGame } from '@domgame-netkit/modelstategame';

type State = { tick: number; total: number };
class Counter extends StateGame<State, undefined, number> {
	protected processFrameInner(inputs: readonly number[]): State {
		return { tick: this.fullState!.tick + 1, total: this.fullState!.total + inputs.reduce((a, b) => a + b, 0) };
	}
}

const history = new FrameHistory<State, number>({ capacity: 300 });
```

`StateGame.restore()` is synchronous and silent so rollback code can rewind several frames without
triggering rendering side effects. `FrameHistory` stores and navigates snapshots but owns no clock,
UI, network, or rollback policy.

See [MERGE_RULES.md](MERGE_RULES.md) for model inheritance semantics.
