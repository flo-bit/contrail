// The adapter's Worker answers requests only. This wraps it so that the Worker's cron trigger
// reaches the app too, as a request to /api/cron carrying the shared secret.
import { readFile, rename, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const directory = resolve('.svelte-kit/cloudflare/worker');
const entry = resolve(directory, 'index.js');
const marker = '// private-status: SvelteKit Worker with the cron trigger forwarded';
const source = await readFile(entry, 'utf8');
if (!source.startsWith(marker)) {
	await rename(entry, resolve(directory, 'sveltekit.js'));
	await writeFile(
		entry,
		`${marker}
import app from './sveltekit.js';

export default {
	...app,
	scheduled(_event, env, ctx) {
		const request = new Request('http://localhost/api/cron', {
			method: 'POST',
			headers: { 'x-cron-secret': env.CRON_SECRET || '', 'content-type': 'application/json' }
		});
		ctx.waitUntil(
			app.fetch(request, env, ctx).then((response) => {
				if (!response.ok) throw new Error('Cron failed: HTTP ' + response.status);
			})
		);
	}
};
`
	);
}
console.log('Worker entry: requests and the cron trigger');
