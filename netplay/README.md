# @hocti/netplay

A thin lifecycle façade over `hostsession`, `framesync`, and optional `rollback`. It makes the
common calls short while preserving every library as an independently configurable component.

```ts
import { composeNetplay } from '@hocti/netplay';

const netplay = composeNetplay({ host, start, pulse, checkpoint, rollback });
netplay.ready();
transport.onControl((from, bytes) => netplay.receiveControl(from, bytes));
transport.onBulk((from, bytes) => netplay.receiveBulk(from, bytes));
frameLoop((frame) => netplay.tick(frame));
```

It does not own transport selection, serialization, game state, UI, rendering, audio, or host
policy. Construct those explicit adapters first and pass their reusable components in.

Support matrix: local or online authority; reliable control/bulk routing; delay lockstep; optional
rollback; browser, desktop, or headless callers. Spectating is intentionally outside the surface.
