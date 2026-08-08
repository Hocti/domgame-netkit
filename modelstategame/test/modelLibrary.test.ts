import { beforeEach, describe, expect, it } from 'vitest';
import { ModelLibrary, ModelMerge, deepClone, multiModelMerge, type FileSource, type ModelBase } from '../src/ModelLibrary';
import { basename, dirname, join } from '../src/path';

/** An in-memory FileSource — the point of the interface is that no filesystem is involved. */
function memorySource(files: Record<string, ModelBase>): FileSource {
	return {
		async list(dir: string) {
			return Object.keys(files)
				.filter((k) => k.startsWith(dir === '.' ? '' : dir))
				.sort();
		},
		async read(path: string) {
			return files[path];
		},
	};
}

beforeEach(() => ModelLibrary.reset());

describe('virtual path helpers', () => {
	it('splits and joins posix-style ids', () => {
		expect(dirname('a/b/c.json')).toBe('a/b');
		expect(dirname('c.json')).toBe('');
		expect(basename('a/b/c.json')).toBe('c.json');
		expect(join('a/b', '../c.json')).toBe('a/c.json');
		expect(join('/a', 'b')).toBe('/a/b');
	});
});

describe('ModelLibrary loading', () => {
	it('indexes documents that name themselves', async () => {
		await ModelLibrary.addPath('.', memorySource({ 'fighters/ken.json': { codeName: 'ken', hp: 100 } }));
		expect(ModelLibrary.getRawQuick('ken')).toMatchObject({ hp: 100 });
		expect(ModelLibrary.rawModelsPath.ken).toBe('fighters/ken.json');
	});

	it('refuses two files claiming the same codeName', () => {
		ModelLibrary.addJson('a.json', { codeName: 'x' });
		expect(() => ModelLibrary.addJson('b.json', { codeName: 'x' })).toThrow(/conflict/);
	});

	it('resolves extendCode before merging', async () => {
		await ModelLibrary.addPath(
			'.',
			memorySource({
				'a.json': { codeName: 'base', hp: 100, speed: 5 },
				'b.json': { codeName: 'fast', extendCode: 'base', speed: 9 },
			})
		);
		expect(await ModelLibrary.autoLoad('fast')).toMatchObject({ hp: 100, speed: 9 });
	});

	it('names the missing model rather than failing later in a merge', async () => {
		await expect(ModelLibrary.autoLoad('nope')).rejects.toThrow(/nope/);
	});

	it('merges every file a wildcard join names, in sorted order', async () => {
		await ModelLibrary.addPath(
			'.',
			memorySource({
				'moves/1.json': { codeName: 'm1', moves: { punch: 1 } },
				'moves/2.json': { codeName: 'm2', moves: { kick: 2 } },
				'ken.json': { codeName: 'ken', join: ['/moves/*'], moves: { throw: 3 } },
			})
		);
		const ken = await ModelLibrary.autoLoad('ken');
		expect(ken.moves).toEqual({ punch: 1, kick: 2, throw: 3 });
	});
});

describe('deepMerge control flags', () => {
	it('child wins by default, parent fills the gaps', () => {
		expect(ModelMerge({ codeName: 'p', a: 1, b: 2 }, { codeName: 'c', b: 9 })).toMatchObject({ a: 1, b: 9 });
	});

	it('replace drops the parent entirely and strips the flag', () => {
		const out = ModelMerge({ codeName: 'p', a: 1, b: 2 }, { codeName: 'c', b: 9, replace: true });
		expect(out).toEqual({ codeName: 'c', b: 9 });
	});

	it('only_extend_keys takes just the listed parent keys', () => {
		const out = ModelMerge({ codeName: 'p', a: 1, b: 2, c: 3 }, { codeName: 'c', only_extend_keys: ['a'] });
		expect(out).toEqual({ codeName: 'c', a: 1 });
	});

	it('remove_keys takes every parent key but the listed ones', () => {
		const out = ModelMerge({ codeName: 'p', a: 1, b: 2, c: 3 }, { codeName: 'c', remove_keys: ['b'] });
		expect(out).toEqual({ codeName: 'c', a: 1, c: 3 });
	});

	it('merges same-length arrays element-wise, and replaces different-length ones', () => {
		expect(ModelMerge({ codeName: 'p', xs: [{ a: 1 }, { a: 2 }] }, { codeName: 'c', xs: [{ b: 1 }, {}] }).xs).toEqual([
			{ a: 1, b: 1 },
			{ a: 2 },
		]);
		expect(ModelMerge({ codeName: 'p', xs: [1, 2, 3] }, { codeName: 'c', xs: [9] }).xs).toEqual([9]);
	});

	it('multiModelMerge stacks in order', () => {
		expect(multiModelMerge([{ codeName: 'a', v: 1 }, { codeName: 'b', v: 2 }, { codeName: 'c' }]).v).toBe(2);
	});
});

describe('deepClone', () => {
	it('copies nested structures without sharing references', () => {
		const src = { a: [{ b: 1 }], c: null };
		const out = deepClone(src);
		out.a[0]!.b = 9;
		expect(src.a[0]!.b).toBe(1);
		expect(out.c).toBeNull();
	});
});
