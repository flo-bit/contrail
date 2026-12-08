// The unit tests are plain TypeScript. They run without the SvelteKit and Cloudflare plugins,
// which do not accept Vitest's server settings.
import { defineConfig } from 'vitest/config';

export default defineConfig({
	test: { include: ['src/**/*.test.ts'], environment: 'node' }
});
