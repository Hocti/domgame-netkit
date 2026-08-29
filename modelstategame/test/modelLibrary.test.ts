import { beforeEach, describe, expect, it, vi } from 'vitest';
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

	it('carries a grandparent’s fields down the whole chain', async () => {
		// The shape every real model set has: engine defaults, a template that fills in the shared
		// vocabulary, and a character that states only what makes it unusual.
		await ModelLibrary.addPath(
			'.',
			memorySource({
				'base.json': { codeName: 'base', hp: 100, body: { mass: 70 } },
				'mid.json': { codeName: 'mid', extendCode: 'base', speed: 5 },
				'top.json': { codeName: 'top', extendCode: 'mid' },
			})
		);
		expect(await ModelLibrary.autoLoad('top')).toMatchObject({ hp: 100, speed: 5, body: { mass: 70 } });
	});

	it('lets the nearer document win over the further one', async () => {
		await ModelLibrary.addPath(
			'.',
			memorySource({
				'base.json': { codeName: 'base', hp: 100 },
				'mid.json': { codeName: 'mid', extendCode: 'base', hp: 50 },
				'top.json': { codeName: 'top', extendCode: 'mid' },
			})
		);
		expect(await ModelLibrary.autoLoad('top')).toMatchObject({ hp: 50 });
	});

	it('applies a control flag once, where it is written, and not again further down', async () => {
		// `mid` disowns `base`. `top` inherits mid's *result*, so base is gone for it too — and the
		// flag itself must not survive into that result, or it would disown `mid` from `top` as well.
		await ModelLibrary.addPath(
			'.',
			memorySource({
				'base.json': { codeName: 'base', hp: 100 },
				'mid.json': { codeName: 'mid', extendCode: 'base', speed: 5, replace: true },
				'top.json': { codeName: 'top', extendCode: 'mid', power: 3 },
			})
		);
		const top = await ModelLibrary.autoLoad('top');
		expect(top).toMatchObject({ speed: 5, power: 3 });
		expect(top.hp).toBeUndefined();
		expect(top.replace).toBeUndefined();
	});

	it('names the missing model rather than failing later in a merge', async () => {
		await expect(ModelLibrary.autoLoad('nope')).rejects.toThrow(/nope/);
	});

	it('loads two models that depend on each other, which is ordinary', async () => {
		// A fighter spawns a projectile whose hit effect belongs to the fighter. Mutual `linkedCode`
		// is not a mistake, so it must not warn and must not throw — it just stops recursing.
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		await ModelLibrary.addPath(
			'.',
			memorySource({
				'a.json': { codeName: 'a', linkedCode: ['b'], hp: 1 },
				'b.json': { codeName: 'b', linkedCode: ['a'], hp: 2 },
			})
		);
		await expect(ModelLibrary.autoLoad('a')).resolves.toMatchObject({ hp: 1 });
		expect(ModelLibrary.getModelQuick('b')).toMatchObject({ hp: 2 });
		expect(warn).not.toHaveBeenCalled();
		warn.mockRestore();
	});

	it('warns and stops rather than overflowing when extendCode loops', async () => {
		// Inheritance cannot be resolved in a loop — something has to be the parent — so unlike a
		// dependency loop this one is worth saying out loud. It still loads.
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		await ModelLibrary.addPath(
			'.',
			memorySource({
				'a.json': { codeName: 'a', extendCode: 'b' },
				'b.json': { codeName: 'b', extendCode: 'a' },
			})
		);
		await expect(ModelLibrary.autoLoad('a')).resolves.toBeTruthy();
		expect(warn).toHaveBeenCalledWith(expect.stringContaining('a -> b -> a'));
		warn.mockRestore();
	});

	it('allows a diamond, which shares an ancestor without being a cycle', async () => {
		await ModelLibrary.addPath(
			'.',
			memorySource({
				'base.json': { codeName: 'base', hp: 100 },
				'l.json': { codeName: 'l', extendCode: 'base' },
				'r.json': { codeName: 'r', extendCode: 'base' },
				'top.json': { codeName: 'top', extendCode: 'l', linkedCode: ['r'] },
			})
		);
		// `base` is reached twice — once up `top → l`, once through `linkedCode: r`. The second visit
		// hits the processed cache before the cycle check, which is what makes a diamond legal.
		await expect(ModelLibrary.autoLoad('top')).resolves.toMatchObject({ hp: 100 });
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
