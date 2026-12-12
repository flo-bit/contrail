import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Use exactly the workerd tooling locked with the package's Wrangler.
const require = createRequire(import.meta.resolve('wrangler'));
const { build } = require('esbuild');
const { Miniflare, Response, convertV4MiniflareOptions } = require('miniflare');

export async function makeRuntime({ did, host, plcUrl, routed }) {
  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(new URL('./worker.mjs', import.meta.url))],
    bundle: true, write: false, format: 'esm', platform: 'browser', logLevel: 'error',
    mainFields: ['module', 'main'], conditions: ['workerd', 'worker', 'browser'], external: ['node:*'],
  });
  const schemas = await Promise.all(['policy', 'about', 'config'].map(async name =>
    JSON.parse(await readFile(join(process.env.WATCH_GROUPS, `lexicons/org/atgrp/${name}.json`), 'utf8'))));
  const key = randomBytes(32).toString('base64');
  const calls = [];
  let beforeListing;
  const opts = convertV4MiniflareOptions({
    modules: true, script: outputFiles[0].text, compatibilityDate: '2026-08-01',
    compatibilityFlags: ['nodejs_compat'], host: '127.0.0.1', port: 0,
    d1Databases: ['DB'], resourcePersistencePath: join(process.env.WATCH_DIR, 'd1'),
    bindings: { FIXTURE: { did, host, plcUrl, schemas }, SPACES_CREDENTIAL_ENCRYPTION_KEY: key },
    async outboundService(request) {
      const url = new URL(request.url);
      const method = url.origin === plcUrl ? 'plc' : url.pathname.split('.').at(-1);
      calls.push(method);
      if (offline || ![host, plcUrl].includes(url.origin)) throw Error('Forbidden network request');
      if (method === 'listWriters' && beforeListing) {
        const mutate = beforeListing;
        beforeListing = undefined;
        await mutate();
      }
      const response = await routed(url, {
        method: request.method, headers: Object.fromEntries(request.headers), redirect: 'error',
        body: request.body ? await request.arrayBuffer() : undefined,
      });
      console.log(method, response.status);
      const headers = Object.fromEntries(response.headers);
      delete headers['content-encoding'];
      delete headers['content-length'];
      return new Response(await response.arrayBuffer(), { headers, status: response.status });
    },
  });
  let offline = false;
  let mf = new Miniflare(opts);
  return {
    calls,
    beforeListing(callback) { beforeListing = callback; },
    async run(options = {}) {
      calls.length = 0;
      const response = await mf.dispatchFetch('https://watch.example', {
        method: 'POST', body: JSON.stringify(options),
      });
      if (!response.ok) throw Error(`Worker status ${response.status}`);
      return response.json();
    },
    async restart() {
      await mf.dispose();
      offline = true;
      mf = new Miniflare(opts);
    },
    online() { offline = false; },
    dispose() { return mf.dispose(); },
  };
}
