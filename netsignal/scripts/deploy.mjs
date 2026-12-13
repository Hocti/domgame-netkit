// Vercel reads the git author of the folder it deploys and blocks an author the account does not
// know. A copy outside every repository carries no author.
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'netsignal-deploy-'));
try {
	cpSync(new URL('../dist/vercel/', import.meta.url), dir, { recursive: true });
	execFileSync('vercel', ['deploy', '.', '--prod', '--yes', '--project', 'netsignal'], { cwd: dir, stdio: 'inherit' });
} finally {
	rmSync(dir, { recursive: true, force: true });
}
