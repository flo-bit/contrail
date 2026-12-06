import { createHash, X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { defineConfig } from '@playwright/test';

// Real PDSes, a private PLC directory and real sign-in on a disposable local network.
for (const name of [
	'STATUS_APP_URL',
	'STATUS_HTTPS_PORT',
	'STATUS_TLS_CERT',
	'STATUS_DOMAIN',
	'NODE_EXTRA_CA_CERTS'
])
	if (!process.env[name])
		throw new Error('Run this suite with `node run.mjs`, not Playwright directly.');
// The proxy serves only its leaf certificate. Pin this run's leaf key after checking that the
// run's own authority signed it. TLS checks stay on; no trust store on this machine changes.
const ca = new X509Certificate(readFileSync(process.env.NODE_EXTRA_CA_CERTS!));
const leaf = new X509Certificate(readFileSync(process.env.STATUS_TLS_CERT!));
if (!leaf.verify(ca.publicKey)) throw new Error('The network certificate was not signed by its CA');
const spki = createHash('sha256')
	.update(leaf.publicKey.export({ type: 'spki', format: 'der' }))
	.digest('base64');

export default defineConfig({
	testDir: './tests',
	workers: 1,
	fullyParallel: false,
	timeout: 600_000,
	expect: { timeout: 45_000 },
	outputDir: 'test-results/output',
	reporter: [['list']],
	use: {
		baseURL: process.env.STATUS_APP_URL,
		actionTimeout: 45_000,
		navigationTimeout: 60_000,
		browserName: 'chromium',
		// Chrome proper honours the certificate pin below; needed on macOS.
		channel: process.platform === 'darwin' ? 'chrome' : undefined,
		launchOptions: {
			args: [
				`--ignore-certificate-errors-spki-list=${spki}`,
				// The network's names resolve to this machine; follow it to the port it is on.
				`--host-resolver-rules=MAP *.${process.env.STATUS_DOMAIN}:443 127.0.0.1:${process.env.STATUS_HTTPS_PORT}`
			]
		},
		// Sign-in artifacts contain credentials. No traces or video.
		trace: 'off',
		video: 'off',
		screenshot: 'off'
	}
});
