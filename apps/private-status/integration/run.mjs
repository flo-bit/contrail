// The private status demo against real PDSes on this machine, with real sign-in through the
// PDS's own consent screen.
//
//   node run.mjs [--https-port <port>] [--screenshots <dir>]   one disposable run of the tests
//   node run.mjs --worker          the same against the built Worker in workerd, at an https
//                                  address inside the network, with webhook notifications on
//   node run.mjs --keep            the same, leaving the network and the app up afterwards
//   node run.mjs --reuse <run>     the tests again on a kept run; add --remove to end it
//   node run.mjs dev                                           a network that stays, and the app
//   node run.mjs down                                          stop that network, keeping its data
//
// A test run contacts nothing outside this machine and changes nothing on it: the network gets
// a random name, its own certificate authority and state under .runs/, takes free ports (never
// 443), and is removed at the end (`down -v` only ever targets the generated definition). Only
// processes this script started are stopped.
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { openSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse, stringify } from 'yaml';

const root = fileURLToPath(new URL('./', import.meta.url));
const app = resolve(root, '..');
process.chdir(root);
process.umask(0o077);
const mode = ['dev', 'down'].includes(process.argv[2]) ? process.argv[2] : 'test';
const argument = (name) => {
	const index = process.argv.indexOf(name);
	return index > 0 ? process.argv[index + 1] : undefined;
};

function freePort() {
	return new Promise((done, fail) => {
		const probe = createServer();
		probe.once('error', fail);
		probe.listen(0, '127.0.0.1', () => {
			const { port } = probe.address();
			probe.close(() => done(port));
		});
	});
}
const taken = (port) =>
	new Promise((done) => {
		const probe = createServer();
		probe.once('error', () => done(true));
		// macOS lets an unprivileged program take a low port only on every address.
		probe.listen(port, port < 1024 ? '0.0.0.0' : '127.0.0.1', () => probe.close(() => done(false)));
	});

const env = { ...process.env };
// A caller's settings must never point startup or cleanup at another network.
for (const key of Object.keys(env))
	if (/^(SG_|DEVNET_|SNOWGLOBE_|STATUS_|ALICE_|BOB_|CAROL_)/.test(key)) delete env[key];
if (process.platform === 'darwin') {
	env.SG_BIND = '127.0.0.1';
	env.SG_ROUTER = 'off';
}

let child;
let interrupted = false;
for (const signal of ['SIGINT', 'SIGTERM'])
	process.on(signal, () => {
		interrupted = true;
		if (child?.pid)
			try {
				process.kill(-child.pid, signal);
			} catch {
				// Already gone.
			}
	});
function run(command, args, { optional = false, cwd = root, extra = {} } = {}) {
	if (interrupted && !optional) return Promise.reject(new Error('Interrupted'));
	return new Promise((done, fail) => {
		child = spawn(command, args, {
			cwd,
			env: { ...env, ...extra },
			stdio: 'inherit',
			detached: true
		});
		child.once('error', fail);
		child.once('exit', (code, signal) => {
			child = undefined;
			if (code === 0 || optional) done(code ?? 1);
			else
				fail(new Error(`${[command, ...args].slice(0, 4).join(' ')} failed (${signal ?? code})`));
		});
	});
}
const snowglobe = (...args) => ['pnpm', ['exec', 'snowglobe', ...args]];
function docker() {
	try {
		execFileSync('docker', ['info'], { stdio: 'ignore' });
	} catch {
		throw new Error('Docker is not running. Start Docker Desktop and retry.');
	}
}
/** The app's own dev server for a network, started from the app's folder. The app gets its
 *  settings, never an account's password. */
const appCommand = (port) => [
	'pnpm',
	[
		'exec',
		'snowglobe',
		'run',
		'--app',
		'status',
		'--',
		'pnpm',
		'--dir',
		app,
		'exec',
		'vite',
		'dev',
		'--host',
		'127.0.0.1',
		'--port',
		String(port),
		'--strictPort'
	]
];

async function persistent() {
	docker();
	env.SG_FILE = resolve(root, 'snowglobe.yml');
	// Without -v: the network's accounts and circles are kept.
	if (mode === 'down') return run(...snowglobe('down'));
	// An ordinary browser reaches the network's sign-in pages only on port 443.
	let httpsPort = argument('--https-port') ?? '443';
	if (!/^\d{3,5}$/.test(httpsPort)) throw new Error('--https-port takes a port number.');
	try {
		// Follow a network that is already up to the port it is on.
		const published = execFileSync('docker', ['port', 'privatestatus-nginx-1', '443/tcp'], {
			encoding: 'utf8',
			stdio: ['ignore', 'pipe', 'ignore']
		});
		httpsPort = published.trim().split(':').pop() || httpsPort;
	} catch {
		if (httpsPort === '443' && (await taken(443)))
			throw new Error(
				'Port 443 is in use by something else (another Snowglobe network, or `tailscale serve`).\n' +
					'Free it to sign in from an ordinary browser. `--https-port <port>` starts the network on\n' +
					'another port, which the app follows but an ordinary browser cannot.'
			);
	}
	env.SG_HTTPS_PORT = httpsPort;
	await run(...snowglobe('up'));
	const port = 5273;
	console.log(
		`\nOpen http://127.0.0.1:${port} (not localhost).\n` +
			'Accounts: alice.test, bob.test, carol.test. Password: pass (local fixtures only).\n' +
			'Stop the network with `node run.mjs down`; it keeps its accounts and circles.\n'
	);
	await run(...appCommand(port), { extra: { STATUS_PORT: String(port) } });
}

async function disposable() {
	let directory;
	let started = false;
	let server;
	const keep = process.argv.includes('--keep');
	const reuse = argument('--reuse');
	const remove = process.argv.includes('--remove');
	const worker = process.argv.includes('--worker');
	try {
		docker();
		const screenshots = resolve(argument('--screenshots') ?? 'test-results/screenshots');
		let run_;
		if (reuse) {
			directory = resolve(reuse);
			run_ = JSON.parse(await readFile(resolve(directory, 'run.json'), 'utf8'));
			Object.assign(env, run_.env);
			started = true;
		} else {
			const httpsPort = argument('--https-port') ?? String(await freePort());
			if (!/^\d{4,5}$/.test(httpsPort)) throw new Error('--https-port takes a port above 1023.');
			await mkdir('.runs', { recursive: true, mode: 0o700 });
			directory = await mkdtemp(resolve('.runs/run-'));
			const definition = parse(await readFile('snowglobe.yml', 'utf8'));
			// Short names keep the PDS host names within the proxy's limits.
			definition.globe = `s${randomBytes(5).toString('hex')}`;
			definition.lexicons.publish = resolve(app, 'lexicons');
			const appPort = await freePort();
			if (worker) {
				// The network's proxy serves the Worker at https://status.app.<domain>, where the
				// PDSes reach it too: for its sign-in client's metadata and for their callbacks.
				const status = definition.apps.find((entry) => entry.name === 'status');
				status.local = { port: appPort };
				status.env.ORIGIN = 'https://status.app.${domain}';
			}
			run_ = {
				globe: definition.globe,
				httpsPort,
				appPort,
				worker,
				env: {
					SG_FILE: resolve(directory, 'snowglobe.yml'),
					// Snowglobe's certificate authority, account secrets and rendered files: this
					// run's own.
					XDG_DATA_HOME: resolve(directory, 'state'),
					SG_HTTPS_PORT: httpsPort
				}
			};
			for (const name of [
				'SG_PROXY_PORT',
				'SG_MAILDEV_WEB_PORT',
				'SG_MAILDEV_SMTP_PORT',
				'SG_PLC_PORT'
			])
				run_.env[name] = String(await freePort());
			Object.assign(env, run_.env);
			await writeFile(env.SG_FILE, stringify(definition), { mode: 0o600 });
			await writeFile(resolve(directory, 'run.json'), JSON.stringify(run_), { mode: 0o600 });

			console.log(
				`Network ${run_.globe} on https port ${httpsPort}; app on http://127.0.0.1:${run_.appPort}`
			);
			started = true;
			await run(...snowglobe('up'));
		}

		// The app, with databases and secrets of this run only.
		const log = resolve(directory, 'app.log');
		run_.cronSecret ??= randomBytes(24).toString('base64url');
		const url = `http://127.0.0.1:${run_.appPort}/`;
		const appUrl = run_.worker
			? `https://status.app.${run_.globe}.local.snowglobe.at`
			: `http://127.0.0.1:${run_.appPort}`;
		if (run_.worker && !reuse)
			await run('pnpm', ['--dir', app, 'run', 'build'], { extra: { STATUS_NETWORK: '' } });
		const up = () =>
			fetch(url).then(
				(r) => r.ok,
				() => false
			);
		if (!(await up())) {
			const command = run_.worker
				? [
						'pnpm',
						[
							...['exec', 'snowglobe', 'run', '--app', 'status', '--'],
							...['node', resolve(root, 'worker.mjs'), directory, String(run_.appPort)]
						]
					]
				: appCommand(run_.appPort);
			server = spawn(...command, {
				cwd: root,
				env: {
					...env,
					STATUS_PORT: String(run_.appPort),
					STATUS_STATE_DIR: resolve(directory, 'd1'),
					// Short, so the test can watch a grant lapse.
					STATUS_LEASE_SECONDS: '20',
					// The test runs the cron trigger's work itself, in both runtimes.
					CRON_SECRET: run_.cronSecret,
					COOKIE_SECRET: randomBytes(32).toString('base64url'),
					SPACES_CREDENTIAL_ENCRYPTION_KEY: randomBytes(32).toString('base64')
				},
				stdio: ['ignore', openSync(log, 'a'), openSync(log, 'a')],
				detached: true
			});
			console.log(`App dev server PID ${server.pid} (log: ${log})`);
			run_.serverPid = server.pid;
			await writeFile(resolve(directory, 'run.json'), JSON.stringify(run_), { mode: 0o600 });
			if (keep) server.unref();
			for (let attempt = 0; ; attempt++) {
				if (interrupted) throw new Error('Interrupted');
				if (await up()) break;
				if (attempt > 120 || server.exitCode !== null) throw new Error('The app did not start.');
				await new Promise((done) => setTimeout(done, 500));
			}
		}

		if (!(reuse && remove))
			await run(
				'pnpm',
				['exec', 'snowglobe', 'run', '--app', 'tests', '--', 'pnpm', 'exec', 'playwright', 'test'],
				{
					extra: {
						STATUS_APP_URL: appUrl,
						STATUS_RUNTIME: run_.worker ? 'workerd' : 'node',
						...(run_.worker
							? { STATUS_CRON_URL: `http://127.0.0.1:${run_.appPort}/cdn-cgi/handler/scheduled` }
							: {}),
						STATUS_CRON_ROUTE: `http://127.0.0.1:${run_.appPort}/api/cron`,
						STATUS_CRON_SECRET: run_.cronSecret,
						// The app's local D1 files, to move its clock on: see the test.
						STATUS_STATE_DIR: resolve(directory, 'd1'),
						STATUS_HTTPS_PORT: run_.httpsPort,
						STATUS_TLS_CERT: resolve(
							env.XDG_DATA_HOME,
							'snowglobe',
							run_.globe,
							'https/leaf.crt'
						),
						STATUS_SCREENSHOTS: screenshots
					}
				}
			);
		if (!(reuse && remove)) console.log(`\nPassed. Screenshots: ${screenshots}`);
	} catch (error) {
		console.error(error instanceof Error ? error.message : 'Failed');
		process.exitCode = 1;
	} finally {
		const leave = (keep || reuse) && !remove && started;
		if (leave) {
			console.log(`\nKept. Again: node run.mjs --reuse ${directory}   End: add --remove`);
			return;
		}
		if (server?.pid && server.exitCode === null)
			try {
				// The dev server this script started, and nothing else.
				process.kill(-server.pid, 'SIGTERM');
			} catch {
				// Already gone.
			}
		else if (reuse)
			try {
				// A kept run's app: the process group this script started for it, and nothing else.
				const { serverPid } = JSON.parse(await readFile(resolve(directory, 'run.json'), 'utf8'));
				if (Number.isInteger(serverPid)) process.kill(-serverPid, 'SIGTERM');
			} catch {
				// Not running.
			}
		if (process.exitCode && directory)
			try {
				console.error((await readFile(resolve(directory, 'app.log'), 'utf8')).slice(-6000));
			} catch {
				// No log.
			}
		if (started) {
			const code = await run(...snowglobe('down', '-v'), { optional: true });
			if (code) {
				process.exitCode = 1;
				console.error(`Teardown failed. The run is kept for repair in ${directory}`);
			} else await rm(directory, { recursive: true, force: true });
		} else if (directory) await rm(directory, { recursive: true, force: true });
	}
}

try {
	await (mode === 'test' ? disposable() : persistent());
} catch (error) {
	console.error(error instanceof Error ? error.message : 'Failed');
	process.exitCode = 1;
}
