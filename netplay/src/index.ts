import type { CheckpointSession, PulseSession, StartBarrier } from 'framesync';
import type { HostReplica } from 'hostsession';
import type { RollbackSession } from 'rollback';

export type NetplayComponents<Config, State, Shared, Command, Input> = {
	host: HostReplica<Shared, Command>;
	start: StartBarrier<Config>;
	pulse: PulseSession<State>;
	checkpoint: CheckpointSession<State>;
	rollback?: RollbackSession<State, Input>;
};

/**
 * Small lifecycle façade over independently useful libraries. It deliberately does not create a
 * transport, simulation, UI, renderer, codec, or policy; callers inject those into each component.
 */
export class NetplayRuntime<Config, State, Shared, Command, Input> {
	constructor(readonly components: NetplayComponents<Config, State, Shared, Command, Input>) {}

	get host(): HostReplica<Shared, Command> {
		return this.components.host;
	}

	get rollback(): RollbackSession<State, Input> | undefined {
		return this.components.rollback;
	}

	ready(): void {
		this.components.start.declareReady();
	}

	reportLoading(progress: number): void {
		this.components.start.reportProgress(progress);
	}

	/** Route one reliable control-lane packet through start and pulse protocol decoders. */
	receiveControl(from: string, data: Uint8Array): boolean {
		return this.components.start.receive(from, data) || this.components.pulse.receive(from, data);
	}

	/** Route one reliable bulk-lane packet through checkpoint validation/recovery. */
	receiveBulk(from: string, data: Uint8Array): boolean {
		return this.components.checkpoint.receive(from, data);
	}

	/** Drive liveness/tuning and optionally advance the shared simulation frame number. */
	tick(frame?: number): void {
		if (frame !== undefined) {
			this.components.pulse.advanceFrame(frame);
			// A periodic checkpoint that landed before this machine reached its frame is held until
			// it does — without this call the held compare was never made.
			this.components.checkpoint.advanceFrame(frame);
		}
		this.components.pulse.tick();
	}

	dispose(): void {
		this.components.start.dispose();
		this.components.pulse.dispose();
	}
}

export function composeNetplay<Config, State, Shared, Command, Input>(
	components: NetplayComponents<Config, State, Shared, Command, Input>
): NetplayRuntime<Config, State, Shared, Command, Input> {
	return new NetplayRuntime(components);
}
