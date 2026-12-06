// Publishes this app's record lexicon and space declaration as `com.atproto.lexicon.schema`
// records in the public repository of the account that is the namespace's authority.
// Others can see the result. It prints what it would do unless called with --publish.
//
//   LEXICON_PDS=https://<the account's server> LEXICON_IDENTIFIER=<handle or DID> \
//   LEXICON_APP_PASSWORD=<an app password> node scripts/publish-lexicons.mjs [--publish]
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const directory = fileURLToPath(new URL('../lexicons/works/atmo/status/', import.meta.url));
const documents = readdirSync(directory)
	.filter((name) => name.endsWith('.json'))
	.map((name) => JSON.parse(readFileSync(join(directory, name), 'utf8')));
const publish = process.argv.includes('--publish');
const { LEXICON_PDS: pds, LEXICON_IDENTIFIER: identifier, LEXICON_APP_PASSWORD: password } =
	process.env;

console.log('DNS (once): TXT _lexicon.status.atmo.works  "did=<the publishing account\'s DID>"');
for (const document of documents)
	console.log(`${publish ? 'Publishing' : 'Would publish'} com.atproto.lexicon.schema/${document.id}`);
if (!publish) {
	console.log('Nothing was sent. Add --publish to write the records.');
	process.exit(0);
}
if (!pds?.startsWith('https://') || !identifier || !password)
	throw new Error('Set LEXICON_PDS, LEXICON_IDENTIFIER and LEXICON_APP_PASSWORD.');

async function xrpc(method, body, token) {
	const response = await fetch(new URL(`/xrpc/${method}`, pds), {
		method: 'POST',
		headers: {
			'content-type': 'application/json',
			...(token ? { authorization: `Bearer ${token}` } : {})
		},
		body: JSON.stringify(body)
	});
	const answer = await response.json().catch(() => ({}));
	if (!response.ok) throw new Error(`${method}: ${response.status} ${answer.error ?? ''}`);
	return answer;
}
const session = await xrpc('com.atproto.server.createSession', { identifier, password });
for (const document of documents) {
	const { uri } = await xrpc(
		'com.atproto.repo.putRecord',
		{
			repo: session.did,
			collection: 'com.atproto.lexicon.schema',
			rkey: document.id,
			record: { ...document, $type: 'com.atproto.lexicon.schema' }
		},
		session.accessJwt
	);
	console.log(uri);
}
console.log(`Now set: TXT _lexicon.status.atmo.works  "did=${session.did}"`);
