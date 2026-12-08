// Starts the built Worker in workerd (wrangler dev) with the settings of the Snowglobe network
// this process was started for (`snowglobe run --app status`). Used by `node run.mjs --worker`.
import { spawn } from 'node:child_process';
import { randomBytes, webcrypto } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const app = fileURLToPath(new URL('../', import.meta.url));
const [directory, port] = process.argv.slice(2);
if (!directory || !/^\d{4,5}$/.test(port ?? '')) throw new Error('worker.mjs <run dir> <port>');
const origin = process.env.ORIGIN;
if (!origin?.startsWith('https://')) throw new Error('The Worker needs its https origin (ORIGIN).');

// A signing key for this run's sign-in client, as `atproto-oauth keygen` makes one.
const pair = await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
	'sign',
	'verify'
]);
const jwk = await webcrypto.subtle.exportKey('jwk', pair.privateKey);
const vars = {
	...Object.fromEntries(
		Object.entries(process.env).filter(([name]) => /^(STATUS_|SG_HTTPS_PORT$|ORIGIN$)/.test(name))
	),
	COOKIE_SECRET: randomBytes(32).toString('base64url'),
	CLIENT_ASSERTION_KEY: JSON.stringify({
		...jwk,
		kid: randomBytes(8).toString('hex'),
		alg: 'ES256',
		use: 'sig'
	}),
	SPACES_CREDENTIAL_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
	CRON_SECRET: process.env.CRON_SECRET || randomBytes(24).toString('base64url')
};
const file = resolve(directory, 'worker.env');
writeFileSync(
	file,
	Object.entries(vars)
		// Single quotes: the key is JSON, and nothing here contains one.
		.map(([name, value]) => `${name}='${value}'\n`)
		.join(''),
	{ mode: 0o600 }
);

const config = resolve(app, '.svelte-kit/cloudflare/worker/wrangler.json');
const state = resolve(directory, 'd1');
const wrangler = (args, options = {}) =>
	new Promise((done, fail) => {
		const child = spawn('pnpm', ['exec', 'wrangler', ...args], {
			cwd: app,
			stdio: 'inherit',
			...options
		});
		for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => child.kill(signal));
		child.once('error', fail);
		child.once('exit', (code) => (code === 0 ? done() : fail(new Error(`wrangler exited ${code}`))));
	});
const quiet = { env: { ...process.env, CI: '1', WRANGLER_SEND_METRICS: 'false' } };
await wrangler(
	['d1', 'migrations', 'apply', 'OAUTH_DB', '--local', '--persist-to', state, '-c', config],
	quiet
);
await wrangler(
	[
		'dev',
		'-c',
		config,
		'--ip',
		'127.0.0.1',
		'--port',
		port,
		'--persist-to',
		state,
		'--env-file',
		file,
		// The Worker sees the address the network's proxy serves it under.
		'--local-upstream',
		new URL(origin).host,
		'--upstream-protocol',
		'https',
		'--test-scheduled',
		'--show-interactive-dev-session=false'
	],
	quiet
);
