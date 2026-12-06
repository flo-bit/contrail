# `@atmo-dev/contrail-spaces-alpha`

Experimental PDS-hosted Spaces synchronization, isolated Contrail projections, and reusable invitation operations. Workspace-private; not deployed or published.

Compatibility tuple:

- Contrail: workspace `0.35.x+`
- Extension: `0.1.0-alpha.0`
- ATProto Spaces: `0.0.0-spaces-alpha-20261124235736` (November 24 release, pinned exactly; `@atproto/lex-data` and `@atproto/lex-json` at `0.1.11`, no workspace overrides needed). Space URIs use `at:space/{spaceDid}/{spaceType}/{skey}[/{authorDid}/{collection}/{rkey}]`, MACs use RFC 9421 HTTP Message Signatures with HPKE secret export, and notifications use webhook tokens registered through `authorizeSpaceSync`.

This is an AppView extension, **not a PDS, Space authority, or OAuth session store**. The application owns user OAuth sessions. Public projections and anonymous routes never read private tables.

## Runtime

```ts
import { createSpacesWorker } from '@atmo-dev/contrail-spaces-alpha/worker';

const spaces = createSpacesWorker({
  projection, // Contrail config; each private collection must set validate: true
  lexicons,   // complete pinned record schema bundle, including referenced schemas
  service: {
    endpoint: 'https://events.example',
    audience: 'did:web:events.example#spaces',
  },
  spaceTypes: {
    'events.example.privateEvent': {
      collections: ['community.lexicon.calendar.event', 'community.lexicon.calendar.rsvp'],
      policy: { $type: 'com.atproto.memberspace.policy' },
    },
  },
});

// Only pass a principal authenticated by the application's own session.
const runtime = spaces.integrated(env, ctx);
await runtime.authorizeSpace({ userDid: session.did, space, delegation });
await runtime.getSpaceRecord({ userDid: session.did, space, collection, uri });
```

Create event Spaces with a published memberspace policy from the start:

```ts
import { createSpace } from '@atmo-dev/contrail-spaces-alpha/consumer';

const { space } = await createSpace(ownerSession, {
  spaceType: 'events.example.privateEvent',
  policy: { $type: 'com.atproto.memberspace.policy', publishPolicy: true },
});
```

Both public-access flags default to false. The runtime checks the authority's `com.atproto.space.policy/self` record with a fresh HPKE KEM exchange, RFC 9421 record MAC (`Accept-Signature` / `Atproto-Space-Record`), exact URI, and CID verification. It never calls owner-only `getSpace` with a Space credential. Unpublished or mismatched policies fail closed; publishing the member list is not required.

An explicit PDS access denial (`AccountNotAuthorized`, `SpaceNotFound`, `NotAuthorized`, etc.) during `authorizeSpaceSync` invalidates that viewer's previous exact-Space read lease. Other viewers, other Spaces/generations, and newer concurrent grants remain intact. Transient network/server failures do not revoke read leases; ambiguous authorization loss never purges verified records.

For managed Spaces, configure `policy: { $type: 'com.atproto.managedspace.policy', managingApp: service.audience }` (`managingApp` must include `#serviceId`) and supply `authorization.authorize` for **both** reads and writes. The owner must also enable `publishPolicy`. The callback is `com.atproto.managedspace.checkAccess` (exact service-auth `lxm`, optional `repo` and `clientId`, returning `{ read, write }`). The runtime calls `authorization.authorize` twice per `checkAccess` request (once for `action: 'read'` and once for `action: 'write'`); `SpaceAuthorizationInput.userDid` is optional and is `undefined` when the authority checks unauthenticated public-read access (writes with no `repo` always evaluate to `false`).

For Spaces whose authority's own host decides access, such as groups on a group host that is its own managing app, configure `policy: { $type: 'authority' }`. No published policy is read and this service is never asked `checkAccess`: the authority issuing a credential for the user's delegation is the only access assertion, and each read still needs that user's own lease. Use it only for authorities the application trusts to enforce their own rules.

Integrated deployment is the default. `standaloneUserApi: true` enables the optional exact-service-authenticated user API. A service audience includes its fragment; account audiences used in credential HTTP signatures are bare account DIDs.

Cloudflare bindings:

- `DB`: D1 database (private tables are separate from all public projection state)
- `SPACES_CREDENTIAL_ENCRYPTION_KEY`: 32-byte base64 secret
- optional `SPACES_QUEUE`: background reconciliation; `waitUntil` is the local fallback
- optional `SPACE_SUBSCRIPTIONS`: Durable Object invalidation hub

### Background sync credential and webhook notifications

A sync credential defaults to a 10-minute lifetime (at most one hour). By default the Space pauses when it expires, until some user calls `authorizeSpace` again. To keep syncing while nobody is active, supply `renewCredential`:

```ts
renewCredential: async ({ space, viewerDid }, { env }) => {
  const session = await restoreAppSession(viewerDid); // any user who can read the Space
  return session
    ? { userDid: session.did, delegation: await getDelegationToken(session, space) }
    : null; // nobody can mint: the Space pauses
},
```

It is called when the stored credential is missing or within `credentialRenewalWindowMs` (default five minutes) of expiry, or during reconciliation when notification registration needs renewal or the authority PDS changed. Returning `null` pauses the Space; throwing is treated as transient and retried with backoff. A refused renewal does not discard a credential that is still valid. Renewal never creates or extends a user's read lease.

Webhook notification registration (`notificationRegistration: "enabled"`, default `"disabled"`, also accepts `(env) => "enabled" | "disabled"`) is opt-in because `authorizeSpaceSync` confirms new registrations synchronously via `POST {service.endpoint}/xrpc/com.atproto.space.confirmRegistration` (requiring `service.endpoint` to be reachable by the PDS and routed to `spaces.fetch`). Because the PDS consumes a single-use delegation token before calling `confirmRegistration`, `authorizeSpace` cannot retry the same delegation after `RegistrationNotConfirmed`; keep registration `"disabled"` in local development or unreachable environments. During background renewal (`renewCredential`), a `RegistrationNotConfirmed` logs a warning, mints a fresh delegation, and retries once without `notify` so sync availability survives webhook outages. Incoming `confirmRegistration` and `notifySpaceUpdate` deliveries authenticate with a stateless HMAC-SHA256 token derived per `(spaceUri, generation)` from `SPACES_CREDENTIAL_ENCRYPTION_KEY` (no database writes occur before PDS authorization succeeds).

Forward the app's scheduled and Queue events to the Spaces handler and route its PDS callbacks through `fetch`. OAuth refresh tokens stay in the app. Credential tokens and their binding keys are encrypted at rest; the private projection and its backups contain plaintext. **Spaces are access-controlled, not end-to-end encrypted.**

Independent work bounds (defaults shown):

```ts
syncBudget: { maxIncrementalOperations: 50, recoveryBatchSize: 50 },
maxRepoStarBytes: 16 * 1024 * 1024,
```

A writer with more than `maxIncrementalOperations` (up to 1000) new operations is recovered from its full `application/vnd.dasl.star` archive instead. Incremental operations and their checkpoint commit in one batch, so keep this near the default on runtimes with small transaction limits. An archive download is bounded by `maxRepoStarBytes` and by a 20-second wait for headers and for each chunk, not by a total duration.

Synchronization authenticates each MAC-bearing response with a fresh HPKE P-256 KEM exchange, verifies `commit` MACs on every `listRepoOps` page, validates STAR archives completely, validates records strictly against the pinned Lexicons (`at:space/...` URIs, datetimes, formats), and checks whole-repo LtHash state before committing private records. Schema-invalid current records are excluded from the private projection: an authenticated invalid update retracts the previous visible value and its derived state while atomically retaining its source CID/revision and advancing the checkpoint. A failed replacement leaves the last verified writer generation visible.

### Failure handling

A writer's host is authoritative for that writer's repo and nothing else.

| Signal | From | Effect |
| --- | --- | --- |
| `SpaceDeleted`, `CredentialRevoked`, access refusal | the authority's host | Purge, drop the credential, or pause |
| the same | another writer's host | Checked with the authority (`listWriters`) first. If it does not agree, only that writer is marked failed |
| `RepoTakendown` | a writer's host | That writer's records are hidden (fenced atomically); restored by full recovery on reinstatement |
| `RepoNotFound` | a writer's host | Refreshes the writer's DID document once to handle recent PDS migration; if still `RepoNotFound` on the current host, treated as an empty repo and cleared cleanly |
| `RepoDeactivated`, `RepoSuspended`, unreachable host, oversized or unverifiable repo, missing KEM key | a writer's host | Verified records are kept; the writer is retried later |
| `RepoTakendown` / `RepoDeactivated` | the authority's host | The Space is suspended, not deleted: data is kept and reconciliation backs off |

A failed writer backs off from one minute, doubling to an hour, never blocks the other writers in the Space, and shortens `nextReconcileAt` to its earliest due retry. A Space whose reconciliation fails backs off on the same schedule. `syncRepo` resolves with `{ outcome, catchUp }` and throws only for Space-level failures.

### Reconciliation, writer lifecycle, and notifications

Each pass calls `com.atproto.space.listWriters` for writers updated since the last processed `spaceRev` (handling both `#repoWrite` and `#repoRemoved`), plus writers on the retry list. A full listing runs when no checkpoint exists, every `fullReconcileIntervalMs` (default one hour), and whenever `lastReconciledAt` is more than 72 hours old (pruning GC'd writers missing from that full listing, while refusing to mass-wipe if the listing unexpectedly reports zero active writers while local writers exist). The checkpoint advances page by page, so an interrupted pass resumes where it stopped and is due again immediately. `authorizeSpace` skips enqueuing a redundant reconcile when the watch is already active at or past the `spaceRev` returned by `authorizeSpaceSync` and has no pending writer failures.

Incoming `com.atproto.space.notifySpaceUpdate` deliveries dispatch by exact `update.$type`:
- `com.atproto.space.defs#repoWrite`: skips already-applied revisions in one local read, advances contiguous `spaceRev`, triggers catch-up on gaps, and re-reads behind hosts after 0.3s and 1s.
- `com.atproto.space.defs#repoRemoved`: skips stale notices whose `spaceRev` is already at or behind the checkpoint, acquires the writer's sync lease, and removes its local projection atomically with a transactional lease fence.
- `com.atproto.space.notifySpaceUpdate#spaceDeleted`: confirms deletion with the authority via `authorizeSpaceSync` (no delegation token required) and purges only on an authoritative `SpaceDeleted` response.
- `com.atproto.space.notifySpaceUpdate#registrationExpired`: reauthorizes with `renewCredential` (catching up if `spaceRev` is ahead) or rejects with HTTP 400 to unregister cleanly when stopped.

## Invitations

```ts
import {
  createSpaceInvitations, invitationLexicon, invitationUrl,
} from '@atmo-dev/contrail-spaces-alpha/invitations';

const invitations = createSpaceInvitations({
  controlSpaceType: 'events.example.invitations',
  invitationCollection: 'events.example.invitation',
  targets: {
    'events.example.privateEvent': ['community.lexicon.calendar.event'],
  },
  restoreOwnerSession: restoreAppSession, // app-owned OAuth SDK client + shared refresh coordination
  preview: readExactEventPreview,        // trusted in-process read; return selected fields only
});

// Host is authenticated. subjectUri is the host's event record in its Space.
const link = await invitations.create(hostSession, {
  space: eventSpace, uri: subjectUri, expiresAt: '2027-01-01T00:00:00Z',
});
const url = invitationUrl('https://events.example', link);

// No guest login needed; this never adds membership or writes an RSVP.
const eventPreview = await invitations.preview(link);

// Guest is authenticated. This restores the offline host's grant and calls
// native putMembers([{ did, read: true, write: true }]) on the host's PDS.
const target = await invitations.accept(guestSession, link);

// The app now writes the RSVP with guestSession, into the guest's own Space
// repo, referencing target.uri. This is a separate, retryable operation.

// For a handle invite, resolve the handle to a DID and grant native membership.
await invitations.addMember(hostSession, { space: eventSpace, did: resolvedDid });

// Stops future redemption, without ejecting members who already accepted.
await invitations.revoke(hostSession, link.rkey);
```

`invitationLexicon(collection)` supplies the record definition to publish under your own NSID. Other applications can use that definition and the same native memberships. Do not publish a third party's namespace.

Invitation definitions live on the host's PDS in a separate `self` control Space with the owner-only `com.atproto.personalspace.policy`. Control-space checks use the owner's OAuth session, not a sync credential. The engine rejects any other control policy; it never makes that Space shared. They contain SHA-256 verifiers, **not usable secrets**. The engine refuses public/shared control Spaces and checks target ownership and configured collection allowlists. It does not add members to that control Space. Secrets are 256-bit random values and belong in URL fragments, not query strings, logs, or public records.

Links are reusable and optionally expiring or DID-bound. Anyone possessing a reusable link can view its selected preview and, after login, join. Revocation and membership changes are separate. A redemption already in flight may race with revocation; this is not an atomic single-use or limited-capacity invitation system.

### Application responsibilities

- Authenticate the host/guest before passing their SDK session to these trusted APIs; never accept a browser-supplied DID as identity.
- Request the appropriate Space grants, including host `manage=update` and owner `read_self` for policy/member-list reads (`read` also covers `read_self`). Calendar repo permissions alone are insufficient. Use `spacesIntegratedOAuthScopes` or narrower `formatSpacePermissionScope` calls, including a separate own-control-Space grant.
- Coordinate interactive and background refreshes against the same authoritative session store across Worker isolates. An in-process mutex plus eventually consistent KV is insufficient.
- Keep the invitation through login using protected, short-lived server state or an HttpOnly secure cookie. Do not place the secret in `returnTo` query parameters. Use `no-store` responses, `no-referrer` policy, and no third-party analytics on invitation pages.
- Validate the link again on POST acceptance. GET/link crawlers must never grant membership or RSVP. Apply CSRF protection and rate limits to the HTTP adapter.
- The preview callback must read only the verified target and return selected event fields—not references, guest lists, counts, credentials, or the raw invitation. A fresh event can be read directly from the owner's PDS while the private index catches up.
- Distinguish host reconnection from invalid/expired invitations without exposing tokens or raw upstream errors. Offline acceptance requires the host's grant to remain refreshable.
- Store guest RSVPs privately, with a deterministic/reusable record key so retries do not duplicate attendance. Never send them to the public repo or public search/OG/calendar pipelines.

After redemption, another compatible app can use the PDS-enforced membership without Alice's OAuth session. Redemption itself still depends on the issuing application holding a valid host grant. `listSpaces` on a PDS lists written repos, not pending invitations; an invitation inbox is separate work.

## PDS operations

Owner helpers from `/consumer`: `createSpace`, `getSpace`, `updateSpacePolicy`, `deleteSpace`, `removeSpaceWriter`, `putSpaceMembers`, `putSpaceMember`, `removeSpaceMembers`, `removeSpaceMember`, `listSpaceMembers`, `createSpaceRecord`, `putSpaceRecord`, `deleteSpaceRecord`. Policies are explicit `$type` objects.

- `createSpace` and `getSpace` return `{ space }` (not `{ uri }`).
- `createSpaceRecord` and `putSpaceRecord` no longer force `validate: false`; the PDS default validation behavior applies unless `validate` is explicitly passed.
- `updateSpacePolicy` replaces the entire object. Read, merge, and send the complete policy to preserve other fields. Changing `$type` discards policy state, including members.
- Member methods call batched `com.atproto.memberspace.putMembers` / `removeMembers` and only work on memberspaces (`PolicyMismatch` otherwise). Membership removal or `write: false` also removes the upstream writer (announced via `#repoRemoved`).
- Managed policies ask the app about both reads and writes via `checkAccess`. When revoking managed write access, the app must also call `removeSpaceWriter` (`com.atproto.space.removeWriter` with `{ space, repo }`).
- `SpaceNotFound` means not found **or not authorized**. It pauses failed connections but never purges data. `SpaceDeleted` confirmed by the authority remains the deletion signal.
- App passwords are refused on space methods (`InvalidToken`); use OAuth with `space:` scopes (or a full account session in local scripts/tests).

This is an unused pre-release implementation targeting the pinned protocol directly. There are no legacy schema migrations, credential conversions, or upgrade-time reauthorization steps — recreate local dev databases on schema/URI updates.

## Validation and remaining gates

```sh
pnpm --filter @atmo-dev/contrail build
pnpm --filter @atmo-dev/contrail test
pnpm --filter @atmo-dev/contrail test:built
pnpm --filter @atmo-dev/contrail-spaces-alpha typecheck
pnpm --filter @atmo-dev/contrail-spaces-alpha test
pnpm --filter @atmo-dev/contrail-spaces-alpha build
pnpm --filter @atmo-dev/contrail-spaces-alpha test:workerd
```

The local workerd smoke exercises real signatures, HPKE KEM, published-policy record verification, STAR/MAC verification, and isolated D1 initialization without contacting any PDS. It is not a real two-account integration test.

Not shipped yet: RSVP application routes/editor/RSVP wiring, distributed app-session coordination, real-PDS owner+guest evidence on the Nov 24 tuple, package publication, and deployment. Also deferred: blobs, private feeds/labels (`com.atproto.label.record` / `!takedown`)/profile hydration, arbitrary private SQL, combined public/private pagination, app-attestation allowlists, and invitation discovery/notifications.
