// Writes the local secrets into the untracked .env: the sign-in secrets (through the OAuth
// CLI) and the key that encrypts stored sync credentials.
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFileSync, chmodSync, existsSync, readFileSync } from 'node:fs';

const run = spawnSync('pnpm', ['exec', 'atproto-oauth', 'setup'], { stdio: 'inherit' });
if (run.status) process.exit(run.status);
const current = existsSync('.env') ? readFileSync('.env', 'utf8') : '';
if (!/^SPACES_CREDENTIAL_ENCRYPTION_KEY=.+/m.test(current)) {
	appendFileSync(
		'.env',
		`${current.endsWith('\n') || !current ? '' : '\n'}SPACES_CREDENTIAL_ENCRYPTION_KEY=${randomBytes(32).toString('base64')}\n`
	);
	console.log('Added SPACES_CREDENTIAL_ENCRYPTION_KEY to .env');
}
chmodSync('.env', 0o600);
