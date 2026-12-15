# API

Everything below is exported from the package root. The simulator is a separate entry,
`@domgame-netkit/netplay/lab` — see [LAB.md](LAB.md).

## Game and transport ports

- `MatchGame<Config, Input>` — `frameMs`, `idleInput`, `inputCodec` (fixed-width `@domgame-netkit/framesync`
  codec), `configCodec` (validates the host's `init`), `hashState(state)`; optional `stateCodec`,
  `modelHash()`, `describeInput(input)`, and for prediction `predictInput(last, framesAhead)` and
  `inputsEqual(a, b)`.
- `MatchConfigShape` — what the layer reads of a config: optional `seed`, and
  `players[i].controllerIndex` (kept per machine when a guest adopts the host's config).
- `MatchLink` — `selfId`, `unreliableOk`, `maxUnreliableBytes`, optional `topology`,
  `send(to, ch, data, reliable)`, `onMessage(cb)`. `MatchChannel` names the three channels used.

## `MatchSession<Config, Input>`

Constructed with `{ game, link, isHost, hostId, peerIds, owners, config, clock?, initialTuning?,
autoTuning?, term?, peerTimeoutMs?, observer? }`. `seatOwners(seatMemberIds, cpuCount)` builds `owners`.

- Handshake: `onConfig`, `declareReady`, `onStart`, `stage`, `config`.
- Input: `sendLocalInput(frame, inputs)`, `flush()`, `have(frame)`, `inputsFor(frame)`,
  `partialRowFor(frame)`, `forget(before)`, `noteFrame(frame, state)`.
- Pulse: `tick()`, `inputDelay`, `rollbackFrames`, `setTuning`, `setAutoTuning`, `autoDelay`,
  `autoRollback`, `onTuning`, `pings()`, `onDesync`.
- Pause: `requestPause(frame)`, `requestResume()`, `mayResume()`, `pause`, `onPauseChange`,
  `snapshot(fn)`, `onSync(cb)`.
- Checkpoints and repair: `configureRecovery`, `publishCheckpoint` (periodic compare only),
  `publishLoad`, `noteStalled`, `noteProgress`, `requestResync`, `forceResync(why, urgent?)`,
  `stuckReport`. Every hard jump starts a new input timeline; datagrams from the old one are dropped.
  A simulation state must survive JSON (finite numbers, no `undefined`): a host refuses to publish
  one that does not, and reports it through `checkpointRejected`.
- Connections: `onConnection(cb(id, 'interrupted' | 'resumed'))` — a machine has been silent for
  `INTERRUPTED_MS`, or is heard again; it is still in the match until `onPeerLost`.
  `peerStats(id)` → `{ pingMs?, interrupted, silentMs, timeoutMs, framesAhead, framesUnacked }`:
  `timeoutMs - silentMs` is the countdown to show. `framesReady` — how far behind a watcher is.
- Peers: `dropPeer`, `declareLeaving`, `onPeerLost`, `migrateHost`, `droppedPeers`,
  `seatsForPeer`, `ownedSeats`, `seatCount`, `isCpuSeat`, `isHostMachine`.
- Step mode: `requestStepMode`, `requestStep`, `onStepMode`, `onStep`, `stepMode`.
- Regulation: `holdFrame()`, `frameAdvantage`.
- `dispose()`.

## `RollbackDriver<State, Input>`

`new RollbackDriver(session, simulation, seats, isCpu)`. `advance(local)` → state or `'stall'`;
`syncBudget()`, `confirmedState()`, `confirmedFrame`, `stateAt(frame)`, `recoverFrom(frame,
state)`, `dropPeer(id)`, `stats` (rollbacks, re-simulated frames, deepest rewind, guesses checked
and wrong).

A session row `f` is the input that turns state `f` into state `f + 1`, in lockstep and under the
driver alike, so machines may arm prediction on different frames and still compute one match.

## `MatchRunner<State, Input, Game?, Config?>`

`new MatchRunner(hooks)` with `frameSeconds`, `present(confirmed)`, and optional `onFrame`,
`onJump`, `onRecovered`, `onStepModeChange`, `isCpuSeat`, `observer`, `now`.

- Set `game`, `session` (owned: disposed by `dispose()`), and optionally `history`
  (`FrameHistoryPort`, structurally `@domgame-netkit/modelstategame`'s `FrameHistory`).
- `wire(session)` registers the snapshot, hard-jump, recovery and step-mode callbacks; `start()`
  from `session.onStart`.
- `advance(sample)` → `'running' | 'inspecting' | 'handshake' | 'finished'`. `present` is handed
  every confirmed frame once, in order — several in one call when a late packet confirms a run.
- `pauseChanged(paused)`, `dropPeer(id)`, `afterJump()`, `commitLoad()`.
- `toggleStepMode()`, `stepOnce()`, `moveInHistory(±1)`, `resumeFromHistory()`.
- Read-only: `started`, `stepping`, `inspectingHistory`, `drivesFrames`.

## `MatchObserver`

Every hook optional and fire-and-forget: lifecycle (`attached`, `disposed`), wire (`packetSent`,
`packetReceived`), pulse (`tuning`, `peerActivity`, `peerLost`), frame (`frame`, `frameHeld`,
`waiting`, `stepMode`), faults (`pulseMismatch`, `checkpointMismatch`, `checkpointRejected`,
`historyMismatch`, `historyRejoined`, `pauseSyncRefused`, `recovered`, `jumped`, `resynced`,
`stuck`), runner (`hitch`, `stalling`, `progress`, `settled`, `rolledBack`, `stepCredit`).

## Tuning

`INPUT_DELAY`, `ROLLBACK_FRAMES`, `PULSE_MS`, `PEER_TIMEOUT_MS`, `INTERRUPTED_MS`, `PAUSE_SYNC_RETRY_MS`,
`RESYNC_COOLDOWN_MS`, `STALL_STUCK_MS`, `MAX_TUNING_FRAMES`, `UI_MAX_TUNING_FRAMES`, and
`autoTuning(srttMs, rttvarMs, max?, frameMs?)`.
