import { basename, dirname, join } from './path.js';

// Nested merge rules control how a child's properties merge into the parent's.
export type ModelInner = {
	// Per-child-property merge rules.
	extens_child?: Record<string, ModelInner>;
	// Parent properties to drop during the merge.
	remove_keys?: string[];
	// The only parent properties to merge in.
	only_extend_keys?: string[];
	// Take the child wholesale, ignoring the parent.
	replace?: true;
};

// Base type for game models.
export type ModelBase = {
	// Unique identifier.
	codeName: string;
	// Parent to inherit from.
	extendCode?: string;
	// Other models this one composes with.
	linkedCode?: string[];
	// Files to merge in (a trailing `*` takes every JSON in the directory).
	join?: string[];
	meta?: {
		description?: string;
		version?: string;
		author?: string;
	};
	// Arbitrary model data.
	vars?: Record<string, unknown>;
	[key: string]: unknown;
};

/**
 * Where model JSON comes from. The library itself never touches a filesystem or the network —
 * a browser cannot list a directory at all, which is exactly the part that has to be injected.
 * `modelstategame/loader-node` provides the node implementation; a browser build supplies a
 * baked manifest instead. Keeping this an interface is what keeps node out of the web bundle.
 */
export interface FileSource {
	/** Paths of the JSON files under `dir`, as keys to pass back to {@link FileSource.read}. */
	list(dir: string): Promise<string[]>;
	read(path: string): Promise<unknown>;
}

export class ModelLibrary {
	static rawModels: Record<string, ModelBase> = {};
	static rawModelsPath: Record<string, string> = {};
	static jsonCache: Record<string, ModelBase> = {};
	static processedModels: Record<string, ModelBase> = {};

	/** Forget everything — for tests, and for unloading a mod set between sessions. */
	static reset(): void {
		this.rawModels = {};
		this.rawModelsPath = {};
		this.jsonCache = {};
		this.processedModels = {};
	}

	/** Read every JSON under `dir` from `source` and index the ones that name themselves. */
	static async addPath(dir: string, source: FileSource): Promise<void> {
		const files = await source.list(dir);
		await Promise.all(
			files.filter((f) => f.endsWith('.json')).map(async (f) => this.addJson(f, (await source.read(f)) as ModelBase))
		);
	}

	/** Index one already-parsed JSON document under the path it came from. */
	static addJson(path: string, data: ModelBase): void {
		this.jsonCache[path] = data;
		if (typeof data?.codeName !== 'string') return;
		const existing = this.rawModelsPath[data.codeName];
		if (existing !== undefined) {
			throw new Error(`model name conflict: ${data.codeName} in ${path} and ${existing}`);
		}
		this.rawModels[data.codeName] = data;
		this.rawModelsPath[data.codeName] = path;
	}

	/**
	 * Resolve `modelId` and everything it depends on, then merge it. Cached after the first call.
	 *
	 * `fromCodes` is the chain currently being resolved, and it is *checked* rather than merely
	 * collected — otherwise a model that leads back to itself recurses until the stack dies, with a
	 * `RangeError` naming nothing.
	 *
	 * **Meeting the chain again is an ordinary stop, not an error.** Two models naming each other in
	 * `linkedCode` is normal and often unavoidable: a fighter spawns a projectile whose hit effect
	 * belongs to the fighter. The visit already in progress will finish loading it, so this one
	 * simply returns. A diamond never reaches here at all — the shared ancestor completes and is
	 * cached before the second branch arrives.
	 *
	 * The one case that warns is a circular `extendCode`, because inheritance genuinely cannot be
	 * resolved: something has to be the parent. Loading continues with what is on hand.
	 */
	static async autoLoad(modelId: string, fromCodes: string[] = [], via: 'extend' | 'link' = 'link'): Promise<ModelBase> {
		const cached = this.processedModels[modelId];
		if (cached) return cached;

		const raw = this.rawModels[modelId];
		if (!raw) throw new Error('rawModels not loaded: ' + modelId);

		if (fromCodes.includes(modelId)) {
			if (via === 'extend') {
				console.warn(`circular extendCode, inheritance stops here: ${[...fromCodes, modelId].join(' -> ')}`);
			}
			return raw;
		}
		fromCodes.push(modelId);

		if (raw.extendCode) await this.autoLoad(raw.extendCode, fromCodes, 'extend');
		if (raw.join?.length) {
			for (const jid of raw.join) {
				// Throws if a joined file was never loaded — better here, naming the model, than
				// as a silently missing property three merges later.
				this.joinHelper(jid, this.rawModelsPath[modelId] ?? '');
			}
		}
		if (raw.linkedCode) {
			for (const lid of raw.linkedCode) await this.autoLoad(lid, fromCodes, 'link');
		}

		const processed = this.processRaw(raw);
		this.processedModels[modelId] = processed;
		return processed;
	}

	/** The cached paths a `join` entry names — one file, or every file under a `…/*` directory. */
	static joinHelper(name: string, fromPath: string): string[] {
		const sourcePath = name.charAt(0) === '/' ? '' : dirname(fromPath);
		if (basename(name) === '*') {
			const dir = join(sourcePath, dirname(name));
			return Object.keys(this.jsonCache)
				.filter((k) => k.startsWith(dir))
				.sort(); // deterministic merge order, whatever order the source listed files in
		}
		const p = join(sourcePath, name);
		if (!this.jsonCache[p]) throw new Error('join file not loaded: ' + p);
		return [p];
	}

	static async prepareModels(models: string[]): Promise<void> {
		for (const m of models) await this.autoLoad(m);
	}

	/**
	 * Apply inheritance (`extendCode`) then file joining (`join`).
	 *
	 * **Inheritance is transitive, and this is where that is decided.** The parent taken here is its
	 * *processed* form — the one that has already absorbed its own parent — so a grandparent's
	 * fields reach a grandchild. Taking the raw document instead (as this did) silently limited
	 * inheritance to one level: in `character → basic_controllable → template_human`, the character
	 * inherited only what `basic_controllable` literally wrote, and lost `phyCont` entirely.
	 *
	 * It works because {@link autoLoad} resolves `extendCode` **before** calling this, which is that
	 * recursion's only purpose. The `rawModels` fallback covers a direct call that skipped it.
	 */
	static processRaw(raw: ModelBase): ModelBase {
		if (raw.extendCode) {
			const parent = this.processedModels[raw.extendCode] ?? this.rawModels[raw.extendCode];
			if (!parent) throw new Error('extendCode not loaded: ' + raw.extendCode);
			raw = ModelMerge(parent, raw);
		}
		if (raw.join?.length) {
			const models: ModelBase[] = [raw];
			for (const jid of raw.join) {
				for (const p of this.joinHelper(jid, this.rawModelsPath[raw.codeName] ?? '')) {
					models.push(this.jsonCache[p] as ModelBase);
				}
			}
			raw = multiModelMerge(models);
		}
		return raw;
	}

	static async getModel(modelId: string): Promise<ModelBase> {
		if (!this.rawModels[modelId]) await this.autoLoad(modelId);
		return this.rawModels[modelId] as ModelBase;
	}

	static getRawQuick(modelId: string): ModelBase | undefined {
		return this.rawModels[modelId];
	}

	static getModelQuick(modelId: string): ModelBase | undefined {
		return this.processedModels[modelId];
	}

	static attachModel(modelId: string, model: ModelBase): void {
		this.rawModels[modelId] = model;
	}
}

/** Stack each model onto the result in order — later entries win. */
export function multiModelMerge(models: ModelBase[]): ModelBase {
	if (models.length === 0) throw new Error('no model to merge');
	let result = models[0] as ModelBase;
	for (let i = 1; i < models.length; i++) result = deepMerge(result, models[i]) as ModelBase;
	return result;
}

/** Merge a parent and a child model (inheritance). Child values win. */
export function ModelMerge(parent: ModelBase, child: ModelBase): ModelBase {
	return deepMerge(parent, child) as ModelBase;
}

/** See MERGE_RULES.md for the full behaviour table. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function deepMerge(parent: any, child: any, way?: ModelInner): any {
	// A non-object child replaces the parent outright.
	if (typeof child !== 'object' || child === null) return child;

	// Spreading an array into an object literal would turn `[a, b]` into `{0: a, 1: b}` — the
	// same values, but no longer an array, so the next merge down the chain takes the
	// "type mismatch, child wins" path and quietly drops the parent.
	const result = Array.isArray(child) ? [...child] : { ...child };
	// The control flags describe the merge; they are not part of its result.
	delete result.extens_child;
	delete result.replace;
	delete result.only_extend_keys;
	delete result.remove_keys;

	if (typeof parent !== typeof child || parent === null) return result;
	// Mismatched shapes (one array, one object) or differing array lengths: child wins whole.
	if (Array.isArray(parent) !== Array.isArray(child)) return result;
	if (Array.isArray(parent) && parent.length !== child.length) return result;

	if (!way) {
		way = {};
		if (child.replace) way.replace = true;
		if (child.only_extend_keys) way.only_extend_keys = child.only_extend_keys;
		if (child.remove_keys) way.remove_keys = child.remove_keys;
	}

	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	const mergeKey = (key: string): any =>
		deepMerge2(parent[key], child[key], child.extens_child ? child.extens_child[key] : undefined);

	if (way.replace) {
		// `result` is already the child, which is the whole point of `replace`.
	} else if (way.only_extend_keys) {
		for (const key of way.only_extend_keys) {
			if (key in parent) result[key] = mergeKey(key);
		}
	} else if (way.remove_keys) {
		for (const key in parent) {
			if (way.remove_keys.includes(key)) continue;
			result[key] = mergeKey(key);
		}
	} else {
		for (const key in parent) result[key] = mergeKey(key);
	}

	return result;
}

/** An absent child property keeps the parent's; otherwise merge the two. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function deepMerge2(parent: any, child: any, way?: ModelInner): any {
	return child === undefined ? parent : deepMerge(parent, child, way);
}

/** Structural deep clone — plain objects, arrays and primitives only. */
export function deepClone<T>(obj: T): T {
	if (obj === null || typeof obj !== 'object') return obj;
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	const clone: any = Array.isArray(obj) ? [] : {};
	for (const key in obj) clone[key] = deepClone(obj[key]);
	return clone as T;
}
