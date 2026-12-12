// Reuse the versioned Groups network fixture, never its runner or state.
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { parse, stringify } from 'yaml';
import { mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

process.umask(0o077);
if (!process.argv[2]) throw Error('Pass the path to the built atmo-groups checkout');
const groups = resolve(process.argv[2]);
const fixture = join(groups, 'integration/snowglobe');
const here = fileURLToPath(new URL('.', import.meta.url));
const cli = join(here, 'node_modules/@openmeet/snowglobe/bin/snowglobe.mjs');
const definition = parse(await readFile(join(fixture, 'snowglobe.yml'), 'utf8'));
const host = 'atmo-groups-grouphost:0.14.0-private';
const pds = 'ghcr.io/bluesky-social/pds@sha256:56a265473c54e76aa69902f73a6ec6eb44d90b49a40526a725bcf69ec3e22f93';
if (definition.grouphosts[0].image !== host || definition.pds[0].image !== pds)
  throw Error('Unexpected Groups fixture version');
const globe = `w${randomBytes(5).toString('hex')}`;
definition.globe = globe;
definition.lexicons.publish = join(groups, 'lexicons');
const env = { ...process.env };
for (const name in env)
  if (/^(SG_|SNOWGLOBE_|DEVNET_|COMPOSE_|GROUPS_|ALICE_|BOB_|CAROL_|NODE_|WATCH_)/.test(name))
    delete env[name];
const docker = (...args) => execFileSync('docker', args, { env, encoding: 'utf8' });
if (!docker('context', 'inspect', '--format', '{{.Endpoints.docker.Host}}').trim().startsWith('unix://') || env.DOCKER_HOST)
  throw Error('Requires local Docker');
docker('image', 'inspect', host, pds);
for (const resource of ['container', 'volume', 'network']) {
  if (docker(resource, 'ls', ...(resource === 'container' ? ['-a'] : []), '-q', '--filter', `label=com.docker.compose.project=${globe}`).trim())
    throw Error('Docker project collision');
}
const used = new Set();
for (const name of ['SG_HTTPS_PORT', 'SG_PROXY_PORT', 'SG_MAILDEV_WEB_PORT', 'SG_MAILDEV_SMTP_PORT', 'SG_PLC_PORT']) {
  do {
    env[name] = await new Promise((ok, fail) => {
      const server = createServer().once('error', fail).listen(0, '127.0.0.1', () => {
        const port = server.address().port;
        server.close(() => ok(String(port)));
      });
    });
  } while (used.has(env[name]));
  used.add(env[name]);
}
const dir = await mkdtemp(join(tmpdir(), 'contrail-watch-'));
Object.assign(env, {
  SG_FILE: join(dir, 'snowglobe.yml'), SG_ROUTER: 'off', SG_BIND: '127.0.0.1',
  XDG_DATA_HOME: join(dir, 'state'), WATCH_DIR: dir, WATCH_GROUPS: groups,
  WATCH_DOMAIN: `${globe}.local.snowglobe.at`, GROUPS_HTTPS_PORT: env.SG_HTTPS_PORT,
  NODE_OPTIONS: `--require "${join(here, 'loopback.cjs')}"`,
});
await writeFile(env.SG_FILE, stringify(definition));
const log = await open(join(dir, 'network.log'), 'w');
let child, interrupted = false;
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => {
  interrupted = true;
  if (child?.pid) try { process.kill(-child.pid, signal); } catch { /* already stopped */ }
});
function run(...args) {
  const cleanup = args[0] === 'down';
  if (interrupted && !cleanup) throw Error('Interrupted');
  return new Promise((ok, fail) => {
    const proc = spawn(process.execPath, [cli, ...args], {
      cwd: dir, detached: true, env,
      stdio: ['ignore', args[0] === 'run' ? 'inherit' : log.fd, log.fd],
    });
    child = cleanup ? undefined : proc;
    proc.once('error', fail);
    proc.once('exit', (code) => {
      child = undefined;
      if (code === 0) ok();
      else fail(Error(`snowglobe ${args[0]} failed (${code})`));
    });
  });
}
console.log(`Disposable network ${globe} (${dir})`);
try {
  await run('up');
  await run('run', '--app', 'tests', '--', process.execPath, join(here, 'exercise.mjs'));
} catch (error) {
  console.error(error.message);
  const output = await readFile(join(dir, 'network.log'), 'utf8');
  for (const [component, status] of Object.entries(Object.fromEntries(
    [...output.matchAll(/Container [a-z0-9]+-([a-z0-9-]+)-1 (\w+)/g)].map(([,name,status]) => [name,status]),
  ))) console.error(component, status);
  for (const token of ['cookieSecret', 'ENOTFOUND', 'ECONNREFUSED', 'EAI_AGAIN', 'unhealthy', 'timeout'])
    if (output.includes(token)) console.error(token);
  process.exitCode = 1;
} finally {
  try {
    await run('down', '-v');
    await log.close();
    await rm(dir, { recursive: true, force: true });
    console.log(`Removed ${globe}`);
  } catch (error) {
    console.error(`Teardown failed; private files retained for repair in ${dir}`);
    throw error;
  }
}
