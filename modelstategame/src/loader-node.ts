// Node.js-only entry point: the one part of model loading that needs a filesystem.
//
// It is a separate entry (`modelstategame/loader-node`) rather than a branch inside
// ModelLibrary because a browser cannot list a directory at all. Importing `node:fs` from the
// core would drag a polyfill into every web bundle to serve a code path the browser can never
// take — so the split is not tidiness, it is the difference between a bundle that builds and
// one that does not.

import { readdir, readFile } from 'node:fs/promises';
import { join as joinPath, relative, sep } from 'node:path';
import type { FileSource, ModelBase } from './ModelLibrary.js';
import { ModelLibrary } from './ModelLibrary.js';

/**
 * A {@link FileSource} rooted at `root`. Paths handed to `ModelLibrary` are posix-style and
 * relative to `root`, so the model ids in a project's JSON stay identical on every platform.
 */
export function nodeFileSource(root: string): FileSource {
	const toKey = (abs: string): string => relative(root, abs).split(sep).join('/');
	return {
		async list(dir: string): Promise<string[]> {
			const entries = await readdir(joinPath(root, dir), { withFileTypes: true, recursive: true });
			return entries
				.filter((e) => e.isFile())
				.map((e) => toKey(joinPath(e.parentPath, e.name)))
				.sort(); // stable order — `join: ['x/*']` merges in this order
		},
		async read(path: string): Promise<unknown> {
			return JSON.parse(await readFile(joinPath(root, path), 'utf8'));
		},
	};
}

/** Load every JSON under `root/dir` into the library. The node equivalent of the old `addPath`. */
export async function addPathFromDir(root: string, dir = '.'): Promise<void> {
	await ModelLibrary.addPath(dir, nodeFileSource(root));
}

/**
 * Read the whole tree into a `path → json` map — for baking a manifest at build time so the
 * browser can call {@link ModelLibrary.addJson} without ever listing a directory.
 */
export async function bakeManifest(root: string, dir = '.'): Promise<Record<string, ModelBase>> {
	const source = nodeFileSource(root);
	const files = (await source.list(dir)).filter((f) => f.endsWith('.json'));
	const out: Record<string, ModelBase> = {};
	for (const f of files) out[f] = (await source.read(f)) as ModelBase;
	return out;
}
