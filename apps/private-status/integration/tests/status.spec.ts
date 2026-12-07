import { mkdirSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';

// The private status demo with real sign-in against two real PDSes on a disposable local
// network: an owner, a member on another PDS, and someone who must see nothing.

const required = (name: string) => {
	const value = process.env[name];
	if (!value) throw new Error(`${name} is missing. Run node run.mjs.`);
	return value;
};
const app = required('STATUS_APP_URL');
const domain = required('STATUS_DOMAIN');
const plc = required('STATUS_PLC_URL');
const port = required('STATUS_HTTPS_PORT');
const ownerPds = required('STATUS_OWNER_PDS');
const guestPds = required('STATUS_GUEST_PDS');
type Name = 'ALICE' | 'BOB' | 'CAROL';
const account = (name: Name) => ({
	handle: required(`${name}_HANDLE`),
	did: required(`${name}_DID`),
	password: required(`${name}_PASSWORD`)
});
const alice = account('ALICE');
const bob = account('BOB');
const carol = account('CAROL');
/** The built Worker in workerd at an https address, with webhook notifications; or the dev
 *  server in Node at a loopback address, without. */
const workerd = process.env.STATUS_RUNTIME === 'workerd';
const shots = required('STATUS_SCREENSHOTS');
mkdirSync(shots, { recursive: true });
const shot = (page: Page, name: string) =>
	page.screenshot({ path: resolve(shots, name), fullPage: true });

const CIRCLE = 'works.atmo.status.circle';
const STATUS = 'works.atmo.status.current';
const circle = `at:space/${alice.did}/${CIRCLE}/flat`;
const circlePath = `/c/${alice.did}/flat`;
const LEASE_MS = 20_000;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;

/** Straight at a PDS from the test runner, on the port the network is published on. */
async function xrpc(
	pds: string,
	method: string,
	options: { params?: Record<string, string>; body?: unknown; token?: string } = {}
) {
	const url = new URL(`${pds}/xrpc/${method}`);
	url.port = port;
	for (const [key, value] of Object.entries(options.params ?? {})) url.searchParams.set(key, value);
	const response = await fetch(url, {
		method: options.body === undefined ? 'GET' : 'POST',
		headers: {
			...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
			...(options.token ? { authorization: `Bearer ${options.token}` } : {})
		},
		body: options.body === undefined ? undefined : JSON.stringify(options.body),
		signal: AbortSignal.timeout(20_000)
	});
	const body: Json = await response.json().catch(() => ({}));
	return { status: response.status, body };
}
/** A password session, used only by the test to look at and change what a server holds. The
 *  app is never given one. */
async function passwordSession(pds: string, who: { did: string; password: string }) {
	const created = await xrpc(pds, 'com.atproto.server.createSession', {
		body: { identifier: who.did, password: who.password }
	});
	expect(created.status).toBe(200);
	return created.body.accessJwt as string;
}

// Every navigation waits for the document, not for \`load\`: a subresource that stalls in
// workerd has held \`load\` past a minute twice. The assertions that follow wait for what they need.
const inNetwork = (url: URL) => url.origin === app || url.hostname.endsWith(`.${domain}`);
const refused = new Set<string>();

/** The account host's own pages: password when asked, then consent. Returns the consent text. */
async function approve(page: Page, who: { handle: string; password: string }, capture?: string) {
	const password = page.locator('input[name=password]');
	const authorize = page.getByRole('button', { name: /^(authorize|accept|allow)/i }).first();
	await expect(password.or(authorize).first()).toBeVisible();
	if (await password.isVisible()) {
		const user = page.locator('input[name=username]');
		if ((await user.count()) && (await user.isEditable()) && !(await user.inputValue()))
			await user.fill(who.handle);
		await password.fill(who.password);
		await page.locator('button[type=submit]').last().click();
	}
	await expect(authorize).toBeVisible();
	if (capture) await shot(page, capture);
	const text = (await page.locator('body').innerText()).replace(/\s+/g, ' ');
	await authorize.click();
	return text;
}

async function signIn(
	browser: Browser,
	who: { handle: string; password: string },
	contexts: BrowserContext[],
	capture?: string
) {
	const context = await browser.newContext({
		serviceWorkers: 'block',
		viewport: { width: 900, height: 760 }
	});
	contexts.push(context);
	// Nothing outside the app and its private network is ever contacted.
	await context.route('**/*', (route) => {
		const url = new URL(route.request().url());
		if (inNetwork(url)) return route.continue();
		refused.add(url.origin);
		return route.abort();
	});
	const page = await context.newPage();
	await page.goto(app, { waitUntil: 'domcontentloaded' });
	// The form is inert until the page's script runs; the dev server may reload it once.
	await expect(page.locator('form:not([inert])')).toBeVisible();
	await page.waitForLoadState('networkidle');
	await page.getByLabel('Your handle', { exact: true }).fill(who.handle);
	await page.getByRole('button', { name: 'Log in', exact: true }).click();
	await page.waitForURL((url) => url.origin !== app, { waitUntil: 'domcontentloaded' });
	const consent = await approve(page, who, capture);
	await page.waitForURL((url) => url.origin === app, { waitUntil: 'domcontentloaded' });
	await expect(page.getByRole('button', { name: 'Sign out' })).toBeVisible();
	return { page, consent };
}

const row = (page: Page, handle: string) => page.locator(`[data-member="${handle}"]`);
const statusOf = (page: Page, handle: string) => row(page, handle).getByLabel('Status');
async function setStatus(page: Page, emoji: string) {
	await page.getByRole('button', { name: emoji, exact: true }).click();
	await expect(page.getByRole('button', { name: emoji, exact: true })).toHaveAttribute(
		'aria-pressed',
		'true'
	);
}
/** Brings the index up to date, as the open page does by itself every 15 s. */
async function syncNow(page: Page) {
	await page.getByRole('button', { name: 'Sync now' }).click();
	await expect(page.getByRole('button', { name: 'Sync now' })).toBeEnabled();
}
/** The app's private D1 database, as its local runtime keeps it on disk. The test reads it, and
 *  moves one stored time into the past instead of waiting ten minutes for it. */
function privateIndex() {
	// Wrangler and the Vite platform proxy keep D1 under slightly different folders.
	const files = (readdirSync(required('STATUS_STATE_DIR'), { recursive: true }) as string[])
		.filter((file) => file.endsWith('.sqlite') && file.includes('D1'))
		.map((file) => resolve(required('STATUS_STATE_DIR'), file));
	for (const file of files) {
		const db = new DatabaseSync(file);
		const found = db
			.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'spaces_watches'`)
			.get();
		if (found) return db;
		db.close();
	}
	throw new Error('The private index database was not found.');
}
const watchOf = (space: string) => {
	const db = privateIndex();
	try {
		return db
			.prepare('SELECT status, generation FROM spaces_watches WHERE space_uri = ?')
			.get(space) as { status: string; generation: number } | undefined;
	} finally {
		db.close();
	}
};
/** What the cron trigger does once a minute when deployed. */
async function runCron() {
	// The built Worker's own cron trigger; the dev server has none, so its route is called.
	const response = workerd
		? await fetch(required('STATUS_CRON_URL'))
		: await fetch(required('STATUS_CRON_ROUTE'), {
				method: 'POST',
				headers: { 'x-cron-secret': required('STATUS_CRON_SECRET') }
			});
	expect(response.status).toBe(200);
}
const timing = async (page: Page, which: 'index' | 'live') =>
	Number(await page.locator(`[data-timing=${which}]`).innerText());

test('private status on real PDSes: owner, member on another PDS, outsider, removal', async ({
	browser
}) => {
	const contexts: BrowserContext[] = [];
	try {
		// ---- the fixtures are real accounts on two different servers ----
		for (const [who, pds] of [
			[alice, ownerPds],
			[bob, guestPds],
			[carol, guestPds]
		] as const) {
			const resolved = await xrpc(pds, 'com.atproto.identity.resolveHandle', {
				params: { handle: who.handle }
			});
			expect(resolved.body.did).toBe(who.did);
			const document = await fetch(Object.assign(new URL(`${plc}/${who.did}`), { port })).then(
				(r) => r.json()
			);
			expect(JSON.stringify(document.service)).toContain(new URL(pds).host);
			expect(document.alsoKnownAs).toContain(`at://${who.handle}`);
		}

		// ---- the owner signs in through her server's own consent screen ----
		const { page: owner, consent } = await signIn(browser, alice, contexts, '01-consent.png');
		// The consent screen names the space by the title of its published declaration.
		expect(consent).toContain('Status circle');
		await expect(owner.getByText('No circles yet')).toBeVisible();

		// ---- a circle, and a first status, read back from the index ----
		await owner.getByLabel('New circle').fill('Flat');
		await owner.getByRole('button', { name: 'Create' }).click();
		await owner.waitForURL((url) => url.pathname === circlePath);
		await expect(owner.getByRole('heading', { name: 'flat' })).toBeVisible();
		await setStatus(owner, '☕');
		await expect(statusOf(owner, alice.handle)).toHaveText('☕');

		// The server holds a member-list space that nobody else can read, with its policy
		// published and its member list not.
		const aliceToken = await passwordSession(ownerPds, alice);
		const space = await xrpc(ownerPds, 'com.atproto.space.getSpace', {
			params: { space: circle },
			token: aliceToken
		});
		expect(space.status, JSON.stringify(space.body)).toBe(200);
		expect(space.body.policy.$type).toBe('com.atproto.memberspace.policy');
		expect(space.body.policy.publishPolicy).toBe(true);
		expect(space.body.policy.publicRead ?? false).toBe(false);
		expect(space.body.policy.publicWrite ?? false).toBe(false);
		expect(space.body.policy.publishMembers ?? false).toBe(false);

		// ---- a member added by handle shows up for the owner before writing anything ----
		await owner.getByLabel('Add someone').fill(bob.handle);
		await owner.getByRole('button', { name: 'Add', exact: true }).click();
		await expect(row(owner, bob.handle)).toContainText('no status yet');
		await shot(owner, '02-owner-added-member.png');

		// ---- the member, on another server, finds the circle and reads it from the index ----
		const { page: member } = await signIn(browser, bob, contexts);
		// His own server cannot tell him about a circle he has not written in; the index can.
		await expect(member.getByRole('link', { name: /flat/ })).toBeVisible();
		await member.getByRole('link', { name: /flat/ }).click();
		await member.waitForURL((url) => url.pathname === circlePath);
		await expect(statusOf(member, alice.handle)).toHaveText('☕');
		// A member is not shown the list of people who have not written.
		await expect(member.getByLabel('Add someone')).toHaveCount(0);
		await setStatus(member, '🎧');
		await expect(statusOf(member, bob.handle)).toHaveText('🎧');

		// His status is in his own repo in the space, on his own server.
		const bobToken = await passwordSession(guestPds, bob);
		const own = await xrpc(guestPds, 'com.atproto.space.getRecord', {
			params: { space: circle, repo: bob.did, collection: STATUS, rkey: 'self' },
			token: bobToken
		});
		expect(own.status, JSON.stringify(own.body)).toBe(200);
		expect(own.body.value.status).toBe('🎧');

		// The index already has it: his write was read back into it.
		await owner.reload();
		await expect(statusOf(owner, bob.handle)).toHaveText('🎧');
		await shot(owner, '03-owner-sees-member.png');

		// ---- a status written by another program, which the app never saw ----
		const elsewhere = await xrpc(guestPds, 'com.atproto.space.putRecord', {
			body: {
				space: circle,
				repo: bob.did,
				collection: STATUS,
				rkey: 'self',
				record: { $type: STATUS, status: '🚲', createdAt: new Date().toISOString() }
			},
			token: bobToken
		});
		expect(elsewhere.status, JSON.stringify(elsewhere.body)).toBe(200);
		if (workerd) {
			// His server tells the owner's, which tells the app: the open page shows it by itself.
			await expect(statusOf(owner, bob.handle)).toHaveText('🚲', { timeout: 60_000 });
			// The cron trigger reaches the app.
			const cron = await fetch(required('STATUS_CRON_URL'));
			expect(cron.status).toBe(200);
		} else {
			// Nothing can tell an app at a loopback address. The index has the old one until asked.
			await owner.reload();
			await expect(statusOf(owner, bob.handle)).toHaveText('🎧');
			await syncNow(owner);
			await expect(statusOf(owner, bob.handle)).toHaveText('🚲');
		}

		// ---- the timing line: the index against a live read of the same circle ----
		await owner.reload();
		await expect(statusOf(owner, bob.handle)).toHaveText('🚲');
		// This load found a current grant, so nothing left the app's own database.
		await expect(owner.getByLabel('Timing')).not.toContainText('after checking your access');
		await owner.getByRole('button', { name: 'Compare with a live read' }).click();
		await expect(owner.locator('[data-timing=live]')).toBeVisible();
		const indexMs = await timing(owner, 'index');
		const liveMs = await timing(owner, 'live');
		console.log(
			`index read ${indexMs} ms; live read ${liveMs} ms (two local PDSes, ${workerd ? 'workerd' : 'Node'})`
		);
		expect(indexMs).toBeLessThan(liveMs);
		await shot(owner, '04-timing.png');

		// ---- none of it is public ----
		for (const [who, pds] of [
			[alice, ownerPds],
			[bob, guestPds]
		] as const) {
			const described = await xrpc(pds, 'com.atproto.repo.describeRepo', {
				params: { repo: who.did }
			});
			expect(described.status).toBe(200);
			expect(described.body.collections).not.toContain(STATUS);
			const listed = await xrpc(pds, 'com.atproto.repo.listRecords', {
				params: { repo: who.did, collection: STATUS }
			});
			expect(listed.body.records ?? []).toEqual([]);
			// Without credentials the space itself answers nothing.
			const anonymous = await xrpc(pds, 'com.atproto.space.getRecord', {
				params: { space: circle, repo: who.did, collection: STATUS, rkey: 'self' }
			});
			expect(anonymous.status).toBeGreaterThanOrEqual(400);
			expect(JSON.stringify(anonymous.body)).not.toContain('🚲');
			expect(JSON.stringify(anonymous.body)).not.toContain('☕');
		}

		// ---- an outsider sees nothing, by the list or by the address ----
		const { page: outsider } = await signIn(browser, carol, contexts);
		await expect(outsider.getByText('No circles yet')).toBeVisible();
		const denied = await outsider.goto(app + circlePath, { waitUntil: 'domcontentloaded' });
		expect(denied?.status()).toBe(404);
		await expect(outsider.getByLabel('Members')).toHaveCount(0);
		// Her own server refuses her too, so the index had nothing else to go on.
		const carolToken = await passwordSession(guestPds, carol);
		const carolRead = await xrpc(ownerPds, 'com.atproto.space.getDelegationToken', {
			params: { space: circle },
			token: carolToken
		});
		expect(carolRead.status).toBeGreaterThanOrEqual(400);
		// A circle that does not exist answers the same.
		expect((await outsider.goto(`${app}/c/${alice.did}/nothing-here`, { waitUntil: 'domcontentloaded' }))?.status()).toBe(404);

		// ---- removal made somewhere else: the grant on the index runs out by itself ----
		await owner.getByLabel('Add someone').fill(carol.handle);
		await owner.getByRole('button', { name: 'Add', exact: true }).click();
		await expect(row(owner, carol.handle)).toContainText('no status yet');
		// Her grant starts during this load: at the earliest when it begins, at the latest when
		// it ends. A slow machine can take seconds in between.
		const loadStarted = Date.now();
		expect((await outsider.goto(app + circlePath, { waitUntil: 'domcontentloaded' }))?.status()).toBe(200);
		await expect(statusOf(outsider, alice.handle)).toHaveText('☕');
		const grantedAt = Date.now();
		// Another program, with the owner's own access, takes her off the list at the server.
		const removed = await xrpc(ownerPds, 'com.atproto.memberspace.removeMembers', {
			body: { space: circle, dids: [carol.did] },
			token: aliceToken
		});
		expect(removed.status, JSON.stringify(removed.body)).toBe(200);
		// The index was not told. Within the grant she still reads its copy...
		if (Date.now() - loadStarted < LEASE_MS - 8_000) {
			expect((await outsider.goto(app + circlePath, { waitUntil: 'domcontentloaded' }))?.status()).toBe(200);
			await expect(statusOf(outsider, alice.handle)).toHaveText('☕');
		}
		// ...and when it has run out, the owner's server is asked again and refuses.
		await outsider.waitForTimeout(Math.max(0, grantedAt + LEASE_MS + 2_000 - Date.now()));
		expect((await outsider.goto(app + circlePath, { waitUntil: 'domcontentloaded' }))?.status()).toBe(404);
		await expect(outsider.getByLabel('Members')).toHaveCount(0);
		await outsider.goto(app, { waitUntil: 'domcontentloaded' });
		// Still listed: the owner's stored member list, last read when she was added, names her.
		// A hint only, gone when the owner's page reads the list again.
		await expect(outsider.getByRole('link', { name: /flat/ })).toBeVisible();
		// The owner's page keeps its copy of the member list for a minute, so a removal made
		// elsewhere can still show there for that long.
		await owner.reload();
		await syncNow(owner);

		// ---- removal made in the app: the grant ends at once ----
		await member.reload();
		await expect(statusOf(member, alice.handle)).toHaveText('☕');
		await owner.getByRole('button', { name: `Remove ${bob.handle}`, exact: true }).click();
		await expect(row(owner, bob.handle)).toHaveCount(0);
		// His status left the index with him.
		await expect(owner.getByLabel('Members')).not.toContainText('🚲');
		expect((await member.goto(app + circlePath, { waitUntil: 'domcontentloaded' }))?.status()).toBe(404);
		await expect(member.getByLabel('Members')).toHaveCount(0);
		await member.goto(app, { waitUntil: 'domcontentloaded' });
		await expect(member.getByText('No circles yet')).toBeVisible();
		await shot(member, '05-removed-member.png');

		// ---- the owner still has her circle after a reload, and can delete it ----
		await owner.goto(app, { waitUntil: 'domcontentloaded' });
		await expect(owner.getByRole('link', { name: /flat/ })).toBeVisible();
		await owner.getByRole('link', { name: /flat/ }).click();
		await expect(statusOf(owner, alice.handle)).toHaveText('☕');
		owner.once('dialog', (dialog) => dialog.accept());
		await owner.getByRole('button', { name: 'Delete circle' }).click();
		await owner.waitForURL((url) => url.pathname === '/');
		await expect(owner.getByText('No circles yet')).toBeVisible();
		const gone = await xrpc(ownerPds, 'com.atproto.space.getSpace', {
			params: { space: circle },
			token: aliceToken
		});
		expect(gone.status).toBeGreaterThanOrEqual(400);
		expect((await owner.goto(app + circlePath, { waitUntil: 'domcontentloaded' }))?.status()).toBe(404);

		// ---- a new circle under the old name starts empty: nothing of the old one returns ----
		await owner.goto(app, { waitUntil: 'domcontentloaded' });
		await owner.getByLabel('New circle').fill('Flat');
		await owner.getByRole('button', { name: 'Create' }).click();
		await owner.waitForURL((url) => url.pathname === circlePath);
		await expect(row(owner, alice.handle)).toContainText('no status yet');
		await expect(owner.getByLabel('Members')).not.toContainText('☕');
		// The people on the old list are not on the new one, in the app or at the server.
		await expect(row(owner, bob.handle)).toHaveCount(0);
		expect((await member.goto(app + circlePath, { waitUntil: 'domcontentloaded' }))?.status()).toBe(404);

		// ---- a quiet circle: nobody can renew its credential, and it is kept ----
		await owner.getByLabel('Add someone').fill(bob.handle);
		await owner.getByRole('button', { name: 'Add', exact: true }).click();
		await expect(row(owner, bob.handle)).toContainText('no status yet');
		expect((await member.goto(app + circlePath, { waitUntil: 'domcontentloaded' }))?.status()).toBe(200);
		await setStatus(member, '🌴');
		const quietSince = Date.now();
		const generation = watchOf(circle)?.generation;
		expect(watchOf(circle)?.status).toBe('active');
		// Both sign out: the app holds no session that could mint a new credential.
		for (const page of [owner, member]) {
			await page.goto(app, { waitUntil: 'domcontentloaded' });
			// The button works once the page's script runs.
			await page.waitForLoadState('networkidle');
			await page.getByRole('button', { name: 'Sign out' }).click();
			await expect(page.getByRole('button', { name: 'Sign out' })).toHaveCount(0);
		}
		// The credential runs out (moved on rather than waited for: ten minutes from these PDSes),
		// and the circle is due a background pass.
		{
			const db = privateIndex();
			try {
				db.prepare('UPDATE spaces_credentials SET expires_at = ? WHERE space_uri = ?').run(
					Date.now() - 1_000,
					circle
				);
				db.prepare('UPDATE spaces_watches SET next_reconcile_at = 0 WHERE space_uri = ?').run(
					circle
				);
			} finally {
				db.close();
			}
		}
		await runCron();
		// Nobody renewed it: idle, not refused. Its data and generation are kept.
		expect(watchOf(circle)).toEqual({ status: 'idle', generation });
		// His grant runs out too.
		await member.waitForTimeout(Math.max(0, quietSince + LEASE_MS + 2_000 - Date.now()));
		// Back later, he still finds the circle in his list, from the index alone...
		const { page: back } = await signIn(browser, bob, contexts);
		await expect(back.getByRole('link', { name: /flat/ })).toBeVisible();
		// ...and opening it asks the owner's server with his own access, which starts it again.
		await back.getByRole('link', { name: /flat/ }).click();
		await back.waitForURL((url) => url.pathname === circlePath);
		await expect(statusOf(back, bob.handle)).toHaveText('🌴');
		await expect(back.getByLabel('Timing')).toContainText('after checking your access');
		expect(watchOf(circle)).toEqual({ status: 'active', generation });
		await shot(back, '06-quiet-circle-back.png');

		expect([...refused], 'origins outside the local network that a page asked for').toEqual([]);
	} finally {
		for (const context of contexts) await context.close();
	}
});
