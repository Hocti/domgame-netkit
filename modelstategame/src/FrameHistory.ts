/** A deterministic simulation frame stored for inspection or replay. */
export type FrameRecord<State, Input = never> = {
	frame: number;
	state: State;
	inputs?: readonly Input[];
	confirmed?: readonly boolean[];
};

export type FrameHistoryOptions<State, Input> = {
	/** Maximum retained records. Oldest records are discarded first. */
	capacity?: number;
	/** Override for states that need a clone other than structuredClone/JSON. */
	clone?: (record: FrameRecord<State, Input>) => FrameRecord<State, Input>;
};

function defaultClone<T>(value: T): T {
	if (typeof structuredClone === 'function') return structuredClone(value);
	return JSON.parse(JSON.stringify(value)) as T;
}

/**
 * A bounded, cursor-based frame timeline.
 *
 * This class owns storage only. It has no clock and never advances or restores a game itself, so
 * callers can use it for a dev replay without coupling simulation code to UI or key bindings.
 * Recording an older/equal frame creates a new branch by discarding that frame and its future.
 */
export class FrameHistory<State, Input = never> {
	readonly capacity: number;
	private readonly cloneRecord: (record: FrameRecord<State, Input>) => FrameRecord<State, Input>;
	private records: FrameRecord<State, Input>[] = [];
	private cursor = -1;

	constructor(options: FrameHistoryOptions<State, Input> = {}) {
		const capacity = options.capacity ?? 300;
		if (!Number.isSafeInteger(capacity) || capacity < 1) {
			throw new RangeError('FrameHistory capacity must be a positive safe integer.');
		}
		this.capacity = capacity;
		this.cloneRecord = options.clone ?? defaultClone;
	}

	get length(): number {
		return this.records.length;
	}

	get currentFrame(): number | undefined {
		return this.records[this.cursor]?.frame;
	}

	get latestFrame(): number | undefined {
		return this.records.at(-1)?.frame;
	}

	get atLatest(): boolean {
		return this.cursor >= 0 && this.cursor === this.records.length - 1;
	}

	record(value: FrameRecord<State, Input>): FrameRecord<State, Input> {
		this.assertFrame(value.frame);
		while (this.records.length && this.records.at(-1)!.frame >= value.frame) this.records.pop();
		this.records.push(this.cloneRecord(value));
		if (this.records.length > this.capacity) this.records.splice(0, this.records.length - this.capacity);
		this.cursor = this.records.length - 1;
		return this.current()!;
	}

	current(): FrameRecord<State, Input> | undefined {
		const value = this.records[this.cursor];
		return value === undefined ? undefined : this.cloneRecord(value);
	}

	latest(): FrameRecord<State, Input> | undefined {
		const value = this.records.at(-1);
		return value === undefined ? undefined : this.cloneRecord(value);
	}

	seek(frame: number): FrameRecord<State, Input> | undefined {
		this.assertFrame(frame);
		const index = this.records.findIndex((value) => value.frame === frame);
		if (index < 0) return undefined;
		this.cursor = index;
		return this.current();
	}

	stepBack(): FrameRecord<State, Input> | undefined {
		if (this.cursor <= 0) return undefined;
		this.cursor--;
		return this.current();
	}

	stepForward(): FrameRecord<State, Input> | undefined {
		if (this.cursor < 0 || this.cursor >= this.records.length - 1) return undefined;
		this.cursor++;
		return this.current();
	}

	truncateAfter(frame: number = this.currentFrame ?? -1): void {
		if (frame < 0) {
			this.clear();
			return;
		}
		this.assertFrame(frame);
		const keep = this.records.findLastIndex((value) => value.frame <= frame) + 1;
		this.records.splice(keep);
		this.cursor = this.records.length - 1;
	}

	exportRecords(): FrameRecord<State, Input>[] {
		return this.records.map((value) => this.cloneRecord(value));
	}

	importRecords(values: readonly FrameRecord<State, Input>[]): void {
		let previous = -1;
		for (const value of values) {
			this.assertFrame(value.frame);
			if (value.frame <= previous) throw new RangeError('FrameHistory records must be strictly increasing.');
			previous = value.frame;
		}
		this.records = values.slice(-this.capacity).map((value) => this.cloneRecord(value));
		this.cursor = this.records.length - 1;
	}

	clear(): void {
		this.records = [];
		this.cursor = -1;
	}

	private assertFrame(frame: number): void {
		if (!Number.isSafeInteger(frame) || frame < 0) {
			throw new RangeError('FrameHistory frame must be a non-negative safe integer.');
		}
	}
}
