import tailwindcss from '@tailwindcss/vite';
import adapter from '@sveltejs/adapter-cloudflare';
import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vite';

const port = Number(process.env.STATUS_PORT || 5273);

export default defineConfig({
	// Loopback sign-in needs 127.0.0.1 and a fixed port.
	server: { host: '127.0.0.1', port, strictPort: true },
	plugins: [
		tailwindcss(),
		sveltekit({
			compilerOptions: {
				runes: ({ filename }) =>
					filename.split(/[/\\]/).includes('node_modules') ? undefined : true
			},
			// A test run keeps its local databases in a folder of its own.
			adapter: adapter(
				process.env.STATUS_STATE_DIR
					? { platformProxy: { persist: { path: process.env.STATUS_STATE_DIR } } }
					: {}
			)
		})
	]
});
