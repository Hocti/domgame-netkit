export type CancelTimer = () => void;

/** Injectable wall/monotonic clock used by frame-session control protocols. */
export interface SessionClock {
	wallNow(): number;
	monotonicNow(): number;
	repeat(callback: () => void, intervalMs: number): CancelTimer;
}

/** Browser/node default. Tests should inject a deterministic clock instead. */
export const systemSessionClock: SessionClock = {
	wallNow: () => Date.now(),
	monotonicNow: () => performance.now(),
	repeat(callback, intervalMs) {
		const timer = setInterval(callback, intervalMs);
		return () => clearInterval(timer);
	},
};
