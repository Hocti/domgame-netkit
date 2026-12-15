// POSIX-style path helpers over the virtual paths model files are keyed by. Deliberately tiny
// and platform-free: model ids are slash-separated strings, never real filesystem paths, so
// pulling in node's `path` (or shimming it for the browser) would be the wrong dependency.

/** Everything before the last `/`, or `''` for a bare name. */
export function dirname(p: string): string {
	const i = p.lastIndexOf('/');
	return i < 0 ? '' : p.slice(0, i);
}

/** Everything after the last `/`. */
export function basename(p: string): string {
	const i = p.lastIndexOf('/');
	return i < 0 ? p : p.slice(i + 1);
}

/** Join segments and resolve `.` / `..`, keeping a leading `/` if there was one. */
export function join(...parts: string[]): string {
	const absolute = parts[0]?.startsWith('/') ?? false;
	const out: string[] = [];
	for (const part of parts) {
		for (const seg of part.split('/')) {
			if (seg === '' || seg === '.') continue;
			if (seg === '..') out.pop();
			else out.push(seg);
		}
	}
	return (absolute ? '/' : '') + out.join('/');
}
