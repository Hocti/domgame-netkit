// @hocti/netplay — the match layer a deterministic game imports rather than copies.
//
// A game supplies a `MatchGame` (frame length, idle input, wire codecs, state hash) and a
// `MatchLink` (bytes to and from named peers). `MatchSession` runs the protocol on top: the start
// handshake, the input packet, the pulse (tuning + liveness), pause and resync, checkpoints, host
// migration. `RollbackDriver` swaps lockstep's wait for prediction. `MatchRunner` is the frame
// loop that drives all three from the game's own clock. Nothing here knows any particular game.
export type { MatchLink } from './link';
export { MatchChannel } from './link';
export type { MatchConfigShape, MatchGame } from './matchGame';
export { describeMatchInput } from './matchGame';
export type { MatchObserver, MatchPacketInfo, MatchTuningInfo } from './observer';
export {
	MatchSession,
	seatOwners,
	type MatchSessionOpts,
	type PauseInfo,
	type PeerLostReason,
	type PeerStats,
	type SessionStage,
} from './matchSession';
export { RollbackDriver, type TickedState } from './rollbackDriver';
export {
	MatchRunner,
	type FrameHistoryPort,
	type MatchRunnerHooks,
	type MatchRunnerStep,
	type RunnableGame,
} from './matchRunner';
export {
	autoTuning,
	INPUT_DELAY,
	INTERRUPTED_MS,
	MAX_TUNING_FRAMES,
	PAUSE_SYNC_RETRY_MS,
	PEER_TIMEOUT_MS,
	PULSE_MS,
	RESYNC_COOLDOWN_MS,
	ROLLBACK_FRAMES,
	STALL_STUCK_MS,
	UI_MAX_TUNING_FRAMES,
} from './tuning';
