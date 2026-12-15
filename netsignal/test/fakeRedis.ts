import type { RedisCall } from '../src/store.ts';

/** The handful of Redis commands `RedisStore` sends, over maps and a supplied clock. */
export function fakeRedis(now: () => number): RedisCall {
	const strings = new Map<string, { value: string; expires: number }>();
	const lists = new Map<string, { items: string[]; expires: number }>();
	const zsets = new Map<string, Map<string, number>>();
	const live = <T extends { expires: number }>(map: Map<string, T>, key: string): T | undefined => {
		const v = map.get(key);
		if (v && v.expires <= now()) {
			map.delete(key);
			return undefined;
		}
		return v;
	};
	const bound = (raw: string | number): { value: number; exclusive: boolean } => {
		const s = String(raw);
		if (s === '-inf') return { value: -Infinity, exclusive: false };
		if (s === '+inf') return { value: Infinity, exclusive: false };
		return s.startsWith('(')
			? { value: Number(s.slice(1)), exclusive: true }
			: { value: Number(s), exclusive: false };
	};
	const inRange = (score: number, lo: string | number, hi: string | number): boolean => {
		const a = bound(lo);
		const b = bound(hi);
		return (a.exclusive ? score > a.value : score >= a.value) && (b.exclusive ? score < b.value : score <= b.value);
	};

	return async (...cmd) => {
		const [name, key, ...rest] = cmd as [string, string, ...(string | number)[]];
		switch (name) {
			case 'SET':
				if (rest.includes('NX') && live(strings, key)) return null;
				strings.set(key, {
					value: String(rest[0]),
					expires: rest[1] === 'PX' ? now() + Number(rest[2]) : Infinity,
				});
				return 'OK';
			case 'GET':
				return live(strings, key)?.value ?? null;
			case 'GETDEL': {
				const v = live(strings, key)?.value ?? null;
				strings.delete(key);
				return v;
			}
			case 'INCR': {
				const v = live(strings, key) ?? { value: '0', expires: Infinity };
				v.value = String(Number(v.value) + 1);
				strings.set(key, v);
				return Number(v.value);
			}
			case 'MGET':
				return [key, ...rest].map((k) => live(strings, String(k))?.value ?? null);
			case 'DEL':
				for (const k of [key, ...rest]) {
					strings.delete(String(k));
					lists.delete(String(k));
				}
				return 1;
			case 'ZADD': {
				const set = zsets.get(key) ?? new Map<string, number>();
				set.set(String(rest[1]), Number(rest[0]));
				zsets.set(key, set);
				return 1;
			}
			case 'ZREM':
				zsets.get(key)?.delete(String(rest[0]));
				return 1;
			case 'ZREMRANGEBYSCORE':
				for (const [m, score] of zsets.get(key) ?? [])
					if (inRange(score, rest[0]!, rest[1]!)) zsets.get(key)!.delete(m);
				return 1;
			case 'ZRANGEBYSCORE':
				return [...(zsets.get(key) ?? [])].filter(([, s]) => inRange(s, rest[0]!, rest[1]!)).map(([m]) => m);
			case 'ZCOUNT':
				return [...(zsets.get(key) ?? [])].filter(([, s]) => inRange(s, rest[0]!, rest[1]!)).length;
			case 'RPUSH': {
				const list = live(lists, key) ?? { items: [], expires: Infinity };
				list.items.push(String(rest[0]));
				lists.set(key, list);
				return list.items.length;
			}
			case 'PEXPIRE': {
				const list = lists.get(key);
				if (list) list.expires = now() + Number(rest[0]);
				return 1;
			}
			case 'RPOP':
				return live(lists, key)?.items.pop() ?? null;
			case 'LPOP': {
				const list = live(lists, key);
				if (!list?.items.length) return null;
				return list.items.splice(0, Number(rest[0]));
			}
			default:
				throw new Error(`fakeRedis: ${name} is not implemented`);
		}
	};
}
