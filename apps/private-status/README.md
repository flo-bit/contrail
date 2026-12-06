# Private status

A small demo of Contrail's private projection. A signed-in person makes a private circle, adds
people by handle, and everyone in it sets a status emoji. The page shows each member's status,
**read from Contrail's private index in this app's D1, not live from the members' servers**, and
says how long that took next to a live read of the same circle.

Nothing is written to a public repository, and there is no fallback to public records.

- SvelteKit 3, Svelte 5, Tailwind 4, `@atmo-dev/kit`, `@svelte-atproto/oauth`, Cloudflare Workers.
- `@atmo-dev/contrail-spaces-alpha` embedded in the Worker (`src/lib/server/spaces.ts`).
- One circle is one space of type `works.atmo.status.circle` on its owner's server, with a
  member-list policy. A status is a `works.atmo.status.current` record, key `self`, in each
  member's own repo in that space.

**Status: not deployed, lexicons not published.** Verified on a local network of real PDSes only
(below). It has never run against a production PDS.

## Run it on a local network (works today)

Needs Docker Desktop and Google Chrome. From the Contrail repository root:

```sh
pnpm install && pnpm build
cd apps/private-status/integration
pnpm install
node run.mjs            # the dev server (Node), about 3 minutes
node run.mjs --worker   # the built Worker in workerd, at an https address, with notifications
```

Each run starts a disposable [Snowglobe](https://www.npmjs.com/package/@openmeet/snowglobe)
network: two released PDSes (`ghcr.io/bluesky-social/pds@sha256:56a2…2f93`, `@atproto/pds` 0.6.0
with `@atproto/space` 0.1.0), a private PLC directory, three accounts, and this app's lexicons
published to the network's own authority. It uses free ports (never 443), its own certificate
authority and its own state under `integration/.runs/`, and removes all of it at the end.
`--keep` leaves a run up; `--reuse <run> --remove` ends it.

To click through it yourself:

```sh
cd apps/private-status && pnpm run setup     # once: local secrets into .env
cd integration && node run.mjs dev           # a network that stays; then open http://127.0.0.1:5273
node run.mjs down                            # stop it, keeping accounts and circles
```

Accounts `alice.test`, `bob.test`, `carol.test`, password `pass` (local fixtures only). This mode
needs port 443 free and the Snowglobe certificate authority trusted by your browser
(`pnpm exec snowglobe trust --dry-run`, then `pnpm exec snowglobe trust`; see
`../../../../SNOWGLOBE.md`). Use separate browser profiles for two accounts at once.

On December 6, 2026 `tailscale serve` held port 443 on this Mac, so `dev` was only checked on
another port (`node run.mjs dev --https-port 44473`): the network and the app start and sign-in
begins, but an ordinary browser cannot follow it there. Nobody has clicked through `dev` mode in
a normal browser yet; the automated runs above are the evidence.

## What the test proves (`integration/tests/status.spec.ts`)

On two PDSes, with sign-in through the PDS's own password and consent pages:

1. The consent page names the space by its declaration's title ("Status circle") and asks for
   read, write and manage on one's own circles, read and write on others'. No `repo:` scope.
2. The owner creates a circle and sets a status. Her server holds a member-list space with its
   policy published, not publicly readable or writable, member list not published.
3. A member added by handle appears on the owner's page before he has written anything.
4. He, on the other PDS, finds the circle in his list (his own server cannot tell him about a
   space he has not written in), reads the owner's status from the index, and sets his own, which
   lands in his own repo in the space on his own server.
5. A status written by another program reaches the index: by the PDS's webhook in `--worker`
   mode, by "Sync now" otherwise.
6. The index read is faster than the live read (printed; see below).
7. None of it is in a public repository or readable without credentials.
8. An outsider gets 404 for the circle, as for one that does not exist.
9. A member removed by another program keeps reading the index's copy until her grant lapses
   (20 s in the test), then is refused. A member removed in the app is refused at once and his
   status leaves the index.
10. Deleting the circle removes it from the index, and a new circle under the same name starts
    empty.

Last runs (December 6, 2026): Node dev server, index 32.5 ms against live 404 ms; workerd, index
1 ms against live 163 ms, with 9 requests for a two-member circle. workerd's clock only moves
when a request does I/O, so its index figure is coarse. Both PDSes are on the same machine, so
the live figure is a floor: real servers add a network round trip per request.

## Run it locally against production PDSes (not verified)

```sh
pnpm run setup
pnpm dev          # http://127.0.0.1:5273, a loopback sign-in client
```

This needs the lexicons published first (next section): sign-in resolves the space declaration
and fails with `invalid_scope` without it. With that done, what the protocol allows from a
loopback address:

| Works from `127.0.0.1` | Needs a public https origin |
| --- | --- |
| Sign-in and consent (loopback client; grants last two weeks) | A confidential client with long-lived grants |
| Creating circles, adding and removing members, setting a status | |
| Reading from the index; the per-person access check | |
| Syncing when a page asks: on load after a grant lapses, after one's own write, every 15 s while a circle is open, and "Sync now" | **Webhook notifications**: a PDS confirms a registration by calling the app, so it must be reachable. Off automatically when `ORIGIN` is not https |
| | **Background sync and credential renewal**: they run from the Worker's cron trigger, which `vite dev` does not have. Locally a circle nobody has open goes stale and its sync credential expires after about ten minutes; the next visit renews it |

Whether production PDSes accept `space:` scopes for a loopback client has not been tried.

## What Florian must do to test with real accounts

Nothing below has been done. Each step is visible to others or creates a resource.

1. **Namespace.** The lexicons use `works.atmo.status.*`, whose authority is the domain
   `status.atmo.works` (`atmo.works` is where Poll, Notes and Slides have theirs; none of those
   is published either, and `_lexicon.status.atmo.works` does not exist). An alternative that
   needs no DNS change: `rsvp.atmo.dev.*`, whose `_lexicon.dev.atmo.rsvp` record already points
   at atmo.rsvp's account. That means renaming the two ids in `lexicons/` and `src/lib/status/ids.ts`
   and publishing from that account. A space type is in every URI, so choose before real use.
2. **Publish the lexicons** from the account that should own the namespace:
   ```sh
   LEXICON_PDS=https://<its server> LEXICON_IDENTIFIER=<handle> LEXICON_APP_PASSWORD=<app password> \
     node scripts/publish-lexicons.mjs            # prints what it would do
   # the same with --publish writes two com.atproto.lexicon.schema records
   ```
3. **DNS:** `TXT _lexicon.status.atmo.works` with value `did=<that account's DID>`.
4. Now `pnpm dev` works against real accounts on PDSes that run the beta. For the rest, deploy:
5. **Cloudflare resources** (then put the ids into `wrangler.jsonc`):
   ```sh
   wrangler d1 create private-status           # binding DB
   wrangler d1 create private-status-oauth     # binding OAUTH_DB
   wrangler kv namespace create OAUTH_STATES
   wrangler d1 migrations apply OAUTH_DB --remote
   ```
6. **Secrets** (`wrangler secret put <name>`): `ORIGIN` (the public https origin, no trailing
   slash; a plain variable is fine), `COOKIE_SECRET` (`pnpm exec atproto-oauth secret`),
   `CLIENT_ASSERTION_KEY` (`pnpm exec atproto-oauth keygen`), `SPACES_CREDENTIAL_ENCRYPTION_KEY`
   (32 random bytes, base64: `openssl rand -base64 32`), `CRON_SECRET` (any long random string).
7. **Deploy:** `pnpm build && pnpm exec wrangler deploy`. The build wraps the Worker so the cron
   trigger posts to `/api/cron`. Routes the PDSes call: `/xrpc/com.atproto.space.confirmRegistration`
   and `/xrpc/com.atproto.space.notifySpaceUpdate`.
8. Use test accounts first. Creating a circle creates a space on that account's server.

## Privacy

- The index holds **plaintext** statuses of every circle someone opened here, in D1 (`DB`),
  together with who was granted access when, each owner's member list as last read, and public
  names of the people in those circles. Sync credentials are encrypted at rest. Spaces are
  access-controlled, not end-to-end encrypted.
- A person reads a circle only with a current grant. A grant starts when the owner's server
  accepts that person's own delegation, and lasts `STATUS_LEASE_SECONDS` (default 900), never past
  the expiry of the credential that server returned (10 minutes from the reference PDS). So someone removed by another app can keep reading the index's copy
  for up to that long; removal in this app ends the grant at once.
- Deleting a circle purges its records here once the owner's server confirms the deletion.
  Removing a member removes their status from the index at the next sync. Nothing else expires:
  there is no retention job yet.
- Avatars load from the public image service (`cdn.bsky.app`), as any profile page does. That
  tells it someone is looking at these people, not which circle they share.
- Responses are `private, no-store`. Logs name operations, never people or circles.

## Workers notes

- `fetch_redirect_error` in `wrangler.jsonc` is needed only for the local test network: the
  sign-in library refuses redirects there with `redirect: "error"`, which workerd rejects without
  the flag. It is harmless in production.
- Sessions are in D1 (`OAUTH_DB`, strongly consistent, with the library's refresh lock), sign-in
  state in KV (`OAUTH_STATES`). In `vite dev` both are local.

## Not built

Invite links, leaving a circle, renaming, a status history, live updates over a WebSocket (the
package has a Durable Object hub; the demo polls), rate limits, and retention.
