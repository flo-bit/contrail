// @atmo-dev/contrail-groups against a real group host and a real PDS on this machine, with the
// index running in workerd. The network setup is atmo-groups' integration/snowglobe.
//
//   node run.mjs                 one disposable run of the suite
//   node run.mjs --keep          the same, leaving the network up afterwards
//   node run.mjs --reuse <run>   the suite again on a kept run; add --remove to end it
//
// A run contacts nothing outside this machine and changes nothing on it: the network gets a
// random name, its own certificate authority and state under .runs/, takes free ports (never
// 443), and is removed at the end (`down -v` only ever targets the generated definition). Only
// processes this script started are stopped.
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse, stringify } from 'yaml';

const root = fileURLToPath(new URL('./', import.meta.url));
process.chdir(root);
process.umask(0o077);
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

const env = { ...process.env };
// A caller's settings must never point startup or cleanup at another network.
for (const key of Object.keys(env))
	if (/^(SG_|DEVNET_|SNOWGLOBE_|GROUPS_|ALICE_|BOB_|CAROL_|DAVE_|ERIN_)/.test(key)) delete env[key];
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
function run(command, args, { optional = false, extra = {} } = {}) {
	if (interrupted && !optional) return Promise.reject(new Error('Interrupted'));
	return new Promise((done, fail) => {
		child = spawn(command, args, {
			cwd: root,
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

async function main() {
	let directory;
	let started = false;
	const keep = process.argv.includes('--keep');
	const reuse = argument('--reuse');
	const remove = process.argv.includes('--remove');
	try {
		try {
			execFileSync('docker', ['info'], { stdio: 'ignore' });
		} catch {
			throw new Error('Docker is not running. Start Docker Desktop and retry.');
		}
		let run_;
		if (reuse) {
			directory = resolve(reuse);
			run_ = JSON.parse(await readFile(resolve(directory, 'run.json'), 'utf8'));
			Object.assign(env, run_.env);
			started = true;
		} else {
			const definition = parse(await readFile('snowglobe.yml', 'utf8'));
			const image = definition.grouphosts[0].image;
			try {
				execFileSync('docker', ['image', 'inspect', image], { stdio: 'ignore' });
			} catch {
				throw new Error(`No image ${image}. Build it first: ./group-host/build.sh`);
			}
			const httpsPort = String(await freePort());
			await mkdir('.runs', { recursive: true, mode: 0o700 });
			directory = await mkdtemp(resolve('.runs/run-'));
			definition.lexicons.publish = resolve(root, '../lexicons/org');
			// Short names keep the host names within the proxy's limits.
			definition.globe = `g${randomBytes(5).toString('hex')}`;
			run_ = {
				globe: definition.globe,
				httpsPort,
				env: {
					SG_FILE: resolve(directory, 'snowglobe.yml'),
					// Snowglobe's certificate authority, account secrets and rendered files: this run's own.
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
			console.log(`Network ${run_.globe} on https port ${httpsPort}`);
			started = true;
			await run(...snowglobe('up'));
		}
		if (!(reuse && remove)) {
			// The suite runs the built packages, in Node and in workerd.
			for (const file of ['../dist/index.js', '../dist/client.js', '../../contrail-spaces/dist/worker.js'])
				if (!existsSync(resolve(root, file)))
					throw new Error('Build the packages first: `pnpm build` at the repository root.');
			await run(
				'pnpm',
				[
					...['exec', 'snowglobe', 'run', '--app', 'tests', '--'],
					...['node', '--test', '--test-concurrency=1', 'suite.test.mjs']
				],
				{
					extra: {
						GROUPS_HTTPS_PORT: run_.httpsPort,
						// The Worker's local D1 files, kept across its restarts within the run.
						GROUPS_STATE_DIR: resolve(directory, 'worker')
					}
				}
			);
		}
	} catch (error) {
		console.error(error instanceof Error ? error.message : 'Failed');
		process.exitCode = 1;
	} finally {
		const leave = (keep || reuse) && !remove && started;
		if (leave) {
			console.log(`\nKept. Again: node run.mjs --reuse ${directory}   End: add --remove`);
		} else if (started) {
			const code = await run(...snowglobe('down', '-v'), { optional: true });
			if (code) {
				process.exitCode = 1;
				console.error(`Teardown failed. The run is kept for repair in ${directory}`);
			} else await rm(directory, { recursive: true, force: true });
		} else if (directory) await rm(directory, { recursive: true, force: true });
	}
}

await main();
