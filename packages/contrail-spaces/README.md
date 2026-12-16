# `@atmo-dev/contrail-spaces`

Experimental PDS-hosted Spaces synchronization, isolated Contrail projections, and reusable invitation operations. Before 1.0 a minor version may change the API, and nothing has run against a production PDS yet. The protocol it speaks is the released one.

Compatibility tuple:

- Contrail: `@atmo-dev/contrail` **0.40.1 or later**, a peer dependency. 0.40.0 is the first release with `resolveProfiles(..., { indexedOnly: true })` (0.39.0 does not have it), and 0.40.1 stores a record only under its own URI. The package itself never calls it: your `people.lookup` does, through your own core. On an older core that option is ignored and a profile lookup is written into the public index, which is why the peer range warns at install.
- Extension: experimental, pre-1.0
- ATProto Spaces: released `@atproto/space` `0.1.0` (public beta), with `@atproto/crypto` `0.5.9`, `@atproto/syntax` `0.8.0`, `@atproto/lex-schema` `0.4.0`, `@atproto/lex-document` `0.2.0`, `@atproto/common-web` `0.5.21`, and `@atproto/lex-data` / `@atproto/lex-json` `0.1.11`. Pinned exactly, no workspace overrides. `@atproto/space` 0.1.0 has the same code as the November 24 alpha. Space URIs use `at:space/{spaceDid}/{spaceType}/{skey}[/{authorDid}/{collection}/{rkey}]`, MACs use RFC 9421 HTTP Message Signatures with HPKE secret export, and notifications use webhook tokens registered through `authorizeSpaceSync`.

```sh
pnpm add @atmo-dev/contrail-spaces @atmo-dev/contrail
```

[`apps/private-status`](../../apps/private-status/README.md) is a small app built on this package, with a run against two real PDSes on a local network.

This is an AppView extension, **not a PDS, Space authority, or OAuth session store**. The application owns user OAuth sessions. Public projections and anonymous routes never read private tables.

**Development upgrade:** recreate the isolated private projection database. The authority checkpoint now includes a certified cursor and authority repo revision/hash. Old processing cursors and freshness timestamps cannot establish this proof. Never reset a shared vault, session store or delivery ledger as part of this change.

## Runtime

```ts
import { createSpacesWorker } from '@atmo-dev/contrail-spaces/worker';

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

On first use of a D1 or SQLite binding, the runtime reads the schema catalog once. It skips `CREATE` statements whose definitions already match. New or differently defined objects still go through `CREATE ... IF NOT EXISTS`, and collections with relation counts still get their column checks. This trades a catalog scan for fewer round trips on Worker startup. No external migration is required **within one storage layout**. A database written by 0.6.x or earlier is a different layout and is refused, not upgraded: see [Storage layout](#storage-layout-no-upgrade-from-06x) before deploying this version over existing data.

On PostgreSQL, several processes may initialize one schema at once. An object another process created first counts as created.

Create event Spaces with a published memberspace policy from the start:

```ts
import { createSpace } from '@atmo-dev/contrail-spaces/consumer';

const { space } = await createSpace(ownerSession, {
  spaceType: 'events.example.privateEvent',
  policy: { $type: 'com.atproto.memberspace.policy', publishPolicy: true },
});
```

Both public-access flags default to false. The runtime checks the authority's `com.atproto.space.policy/self` record with a fresh HPKE KEM exchange, RFC 9421 record MAC (`Accept-Signature` / `Atproto-Space-Record`), exact URI, and CID verification. It never calls owner-only `getSpace` with a Space credential. Unpublished or mismatched policies fail closed; publishing the member list is not required.

`publicRead` and `publicWrite` in the type's policy are compared with the published ones (absent means false). `publishMembers` is compared only when the type states it: with `publishMembers: false`, a Space whose policy publishes its member list (one event's guest list made public, say) is `PolicyMismatch`. At connection (`authorizeSpace`) that refuses the Space before it is watched; at a later reconciliation it pauses a watched Space, like any other mismatch. Leave it out to accept either.

```ts
policy: { $type: 'com.atproto.memberspace.policy', publishMembers: false },
```

A refusal from the authority (see [Failures](#what-a-failure-means)) during `authorizeSpaceSync` invalidates that viewer's previous exact-Space read lease and their lapsed ones. Other viewers, other Spaces, and newer concurrent grants remain intact. Token problems and outages revoke nothing; ambiguous authorization loss never purges verified records.

### The policy is decided per Space

A Space type lists the baseline policies its Spaces may publish (`policy`, one or an array). Each Space is decided when it is first connected, from its authority's verified `com.atproto.space.policy/self`, and the decision (`memberspace`, `managedspace` or `authority`) is stored with it:

- A published memberspace or managedspace is checked against the type's `policy` as above. A published personalspace, or a baseline policy that does not match, is `PolicyMismatch`.
- Anything else is refused, unless the type has an `authority` hook that accepts it. The hook is asked only for a Space that publishes a verified policy that is not a baseline one, never when nothing is published:

```ts
spaceTypes: {
  'community.lexicon.calendar.collection': {
    collections: [EVENT, RSVP],
    policy: { $type: 'com.atproto.memberspace.policy' },    // private events
    // A group's calendar of the same type: its group host decides.
    authority: ({ host, published }) =>
      host === GROUP_HOST && published?.$type === 'org.atgrp.policy',
  },
},
```

The hook gets `{ space, spaceType, authorityDid, host, published }`; `host` is the origin requests go to (after `protocol.hostFor`). Every reconciliation reads the policy again and decides again; a different kind is `PolicyChanged`, which pauses the Space. The decision is never switched silently, and a `PolicyChanged` Space stays paused, with its data, until its owner deletes and recreates it (then `authorizeSpace({ rediscover: true })` decides afresh). Without a hook no Space can be treated as authority-decided.

For an authority-decided Space no published policy is checked against configuration and this service is never asked `checkAccess`: the authority issuing a credential for the person's own delegation is the only access assertion, and each read still needs that person's own lease. Accept only hosts the application trusts to enforce their own rules. Member lists (`listSpaceMembers`, `includeInvited`) are for memberspaces only, decided per Space.

**Serving an authority-decided Space from what the application knows (`localAccess`, off unless set).** Some authorities publish, inside their Spaces, the records their own decision is made from: a group host's roster and each Space's policy. An application that syncs those can answer "may this person read?" itself. `localAccess({ userDid, spaceUri, authorityDid, spaceType }, { env, db })` is asked only for an authority-decided Space, only for a read, and by default only when the person has no live grant; returning `true` serves the stored copy without asking the authority. It is never asked for a memberspace, a managed Space, a personalspace or a read without a person. Nothing here bounds what it returns: the application owns how stale its own answer may be. `@atmo-dev/contrail-groups` is the implementation for group hosts.

For managed Spaces, include `{ $type: 'com.atproto.managedspace.policy', managingApp: service.audience }` (`managingApp` must include `#serviceId`) and supply `authorization.authorize` for **both** reads and writes. The owner must also enable `publishPolicy`. The callback is `com.atproto.managedspace.checkAccess` (exact service-auth `lxm`, optional `repo` and `clientId`, returning `{ read, write }`). The runtime calls `authorization.authorize` twice per `checkAccess` request (once for `action: 'read'` and once for `action: 'write'`); `SpaceAuthorizationInput.userDid` is optional and is `undefined` when the authority checks unauthenticated public-read access (writes with no `repo` always evaluate to `false`).

`protocol.hostFor(did, resolved)` decides where an account's requests go. It is called for **every** DID the package resolves, without being told why: Space authorities, each writer's PDS, and the public profile read in `namePeople`. **Return `resolved` for any DID you do not pin**; return another origin to pin an account to the host it was approved at (so a DID document changed since cannot move its reads), or `null` to refuse without a request (`HostNotAllowed`). Returning `null` for ordinary accounts breaks every Space they host or write in. A refusal pauses nothing and revokes nothing.

`localAccess` is also handed `context.stored`, which reads the authority's own Spaces as the authority for this one decision: `generation(space)`, `authoritySyncedAt(space)` and `records(space, collection, uris)`. They answer what the runtime answers the authority itself (a served watch, `allowStored`, the type's collections) and null otherwise, and they do not load or check again the watch the decision is already about. The hook may return `{ read, evidence }` instead of a boolean; a read that authorizes twice (`readSpace`, `getSpaceRecords`, a `filterIn` page) is then released only if both answers carry the same `evidence`. A `true` or `{ read: true }` is checked once more before it counts, in one statement: every Space the hook read from through `context.stored` must still be the generation that was loaded, with no rewrite under way and none begun since (a roster rewritten while it was being read proves nothing, finished or not). Otherwise the answer is no, for this call only. Records the hook reads some other way (its own SQL on `context.db`) are not covered; read the authority's records through `context.stored`.

A Space type can opt into `checkLeases: true` to make `localAccess` mandatory even with a live personal lease. It then receives `hasLease` and `generation`. If that lease runs out while the hook is deciding, its yes is not used. The `allowHost` hook can bind the authority to an origin before exchange and during sync. `allowStored` can veto access to a quarantined copy, including owner and anonymous reads. Groups uses these together; ordinary Space types are unchanged. Lease expiry is bounded from the start of authorization, not the end of the network exchange.

What a chosen host is trusted with: it receives each person's delegation token for that authority's Spaces, and for authority-decided Spaces its answer alone grants the read lease. It cannot forge records or a published policy, because the keys that verify them come from the DID document, not from the host.

There is no HTTP API for people. The application authenticates its own users and calls `spaces.integrated(env, ctx)` in the same Worker; `spaces.fetch` serves only the PDS callbacks (`confirmRegistration`, `notifySpaceUpdate`) and, for managed Spaces, `checkAccess`. A service audience includes its fragment; account audiences used in credential HTTP signatures are bare account DIDs.

A person who is not a Space's owner gets the same `Forbidden` error for a Space they may not read and for one this service does not sync. Only the owner is told `SpaceUnavailable`.

### What a failure means

Every error a runtime method throws is a `SpacesRuntimeError` with a stable `code`, `status` and `outcome` (constructor options such as an unknown Space type throw `TypeError` from `createSpacesWorker` itself):

| `outcome` | When | What happens | What the app shows |
| --- | --- | --- | --- |
| `refused` | A membership or access code in an XRPC error from the Space's host (`SpaceNotFound`, `AccountNotAuthorized`, `NotAuthorized`, `AppNotAuthorized`, `CredentialRevoked`), a policy that does not verify or match (`PolicyNotPublished`, `PolicyMismatch`, `PolicyVerificationFailed`, `PolicyChanged`), and `Forbidden` from local checks | The person's grant goes; a policy refusal or `SpaceNotFound` from the authority during sync pauses the Space | Not theirs to read: the same as a missing Space |
| `reauthorize` | Token, scope and consent codes (`InvalidDelegationToken`, `AuthRequired`, `ScopeMissing`, `InvalidToken`, `ExpiredToken`, …), a host not accepting our credential (`CredentialExpired`, `InvalidCredential`, `BadSpaceSignature`), `CredentialMissing` (no current credential here), and, for the owner only, `SpaceUnavailable` (not synced here yet) | Nothing is revoked or paused | Ask them to sign in again or grant more, then `authorizeSpace` |
| `unavailable` | A bare 401/403 without a known XRPC error, an HTML error page, 5xx, and `Unavailable` (timeouts, network errors, an unresolvable DID, storage) | Nothing is revoked or paused; sync backs off | Try again later |
| `request` | An answer about the request, not about access: `InvalidRequest` (bad input), `UnsupportedSpace`, `RecordNotFound`, `BlobNotFound`, `BlobTooLarge`, `RediscoveryRequired` / `RediscoveryNotAllowed` (409: the Space was deleted here; pass `rediscover: true` if its owner recreated it), `SubscriptionsDisabled`, and other 4xx answers | Nothing | Read `code` |

`code` is the host's own XRPC code where there is one (`UpstreamFailure` otherwise), and `message` can be the host's: log `code` and `outcome`, never the message. `Unavailable` keeps the original error on `cause`, which can name hosts: do not log it either.

A `CredentialRevoked` for the Space's sync credential says that the person whose delegation bought it lost access, not that the Space is gone: their grant goes, the credential is dropped, and the Space goes **idle** until someone else's `authorizeSpace` or a renewal buys a new one. Other members keep reading in the meantime. A writer's host is believed about its own repo only: a Space-level claim from it (`SpaceDeleted`, `CredentialRevoked`, `CredentialExpired`, a refusal) is confirmed with the authority first.

### Reading for one person

Every read takes the `userDid` of a person the application authenticated. The Space's owner always reads; anyone else needs a current **read grant** for that exact Space.

```ts
// Starts or renews the grant: the authority is asked with this person's own delegation.
await runtime.authorizeSpace({ userDid, space, delegation, wait: true });

await runtime.getAccess({ userDid, space });      // { read, grantedAt?, expiresAt? }, local only
await runtime.listSpaceRecords({ userDid, space, collection });
await runtime.getSpaceState({ userDid, space });  // { generation, credentialExpiresAt?, lastSyncedAt?, authoritySyncedAt?, writers, failedWriters, ... }
// generation identifies the active copy. credentialExpiresAt is ISO, omitted for absent/expired
// shared credentials; it proves neither a personal read nor readiness.
// lastSyncedAt: a pass ended, finished or not. authoritySyncedAt: the authority's own repo was
// read to the end as of then. A complete listing must cover the issued revision and match the
// authority checkpoint. Only a certified cursor can prove an unchanged incremental target or
// support the same-revision shortcut. Failures on other writers can still be retried separately.
await runtime.syncSpace({ userDid, space, repo: userDid, wait: true }); // read your own write back
```

`listSpaceRecords` returns at most `limit` records (default 50, at most 200) and a `cursor` whenever the page is full. Pass it back for the next page; a page without `cursor` is the last. A full last page still returns one, so the page after it can be empty. By default records come newest record time first, then by URI; with `search`, the best match comes first. Use only the cursor returned by the preceding page of the same query. It marks a sort position, not an offset, and is not bound to the Space, writer or filters. Changing those can skip results; a malformed cursor or one for a different sort can restart pagination. Pages are read from the current index, so a write that changes the order of results, including one that changes search ranks, can cause records to be skipped or repeated.

```ts
let cursor: string | undefined;
do {
  const page = await runtime.listSpaceRecords({ userDid, space, collection: RSVP, limit: 200, cursor });
  rsvps.push(...page.records);
  cursor = page.cursor;
} while (cursor);
```

### Batch reads in one Space

Use `getSpaceRecords` instead of looping over `getSpaceRecord` for known addresses. For the other direction, declare the target field in the collection's `queryable` configuration (for example `queryable: { subject: {} }`) and use `filterIn`. A field called `uri` means the **value's** `uri`, not the address of the record.

```ts
const { records: parents } = await runtime.getSpaceRecords({
  userDid, space, collection: POST, uris: parentUris,
});

let cursor: string | undefined;
do {
  const page = await runtime.listSpaceRecords({
    userDid, space, collection: LABEL, did: groupDid,
    filterIn: { field: 'uri', values: postUris }, limit: 200, cursor,
  });
  labels.push(...page.records);
  cursor = page.cursor;
} while (cursor);
```

- Both take up to 80 strings (each at most 8192 UTF-16 code units, duplicates included). Empty arrays match nothing but still require permission. Split larger inputs; deduplicate filter values before splitting. There is no cross-call snapshot. Bound the total work in your application and handle a budget overrun explicitly rather than treating a partial page as complete.
- Exact results follow input order, including duplicates. A missing, hidden, other-collection or other-Space address has a `null` slot. This method returns just `records`, without reference hydration.
- `filterIn` matches any supplied string exactly, once per matching row. Use `did` to require a particular writer. The limit and cursor are global across the values, with normal list ordering, references and pagination; keep the filter unchanged until the cursor disappears. Do not combine with search, scalar or range filters.
- Both use the normal exact-Space permissions (including the existing get/list method names for managed policies). Each batch or page rechecks permission and Space generation before returning. Without `userDid` the same direct public edition must still be approved. A lost grant fails the whole call, never individual slots. Neither method accepts a scheduled snapshot grant.

Initialization adds an index on `(scope_key, uri)` per isolated collection. Allow for the initial index build and extra storage on existing projections; no replay or reauthorization required. Typed mocks of `IntegratedSpacesRuntime` must implement `getSpaceRecords`.

**Several reads of one Space on one authorization (`readSpace`).** Each call above authorizes on its own, which costs its statements again for every list on a page. `readSpace` authorizes one person for one Space, runs a callback with a reader, then authorizes them again from the database and returns the callback's result only if they may still read and the generation and the decision's evidence are what they were:

```ts
const page = await runtime.readSpace({ userDid, space }, async (reader) => {
  const posts = await reader.listRecords({ collection: POST, limit: 50 });
  const parents = await reader.getRecords({ collection: POST, uris: posts.records.map(parentOf) });
  return { posts: posts.records, parents: parents.records };
});
```

- The reader has `listRecords`, `getRecords` and `freshness`, with the inputs of `listSpaceRecords`, `getSpaceRecords` and `getSpaceFreshness` minus the person and the Space. It reads the local projection only and stops working when the callback returns.
- Nothing is released on a change in between: a revoked, replaced or lapsed grant, a different generation, a paused Space, an `allowStored` veto, a `localAccess` answer that is `false` or names other `evidence`, a replaced public edition. All of these are `Forbidden`, as for a person who may not read; whatever the callback read is discarded. An explicit revocation during a read also discards its result when local access still permits a new read. Await all queries. A failed or unfinished query invalidates the session even if the callback catches the error. The callback's own error passes through unchanged.
- Return data only through the callback's result. Do nothing in it but read: no writes, no `authorizeSpace` or `syncSpace`, no host or network calls, no streaming. A session is one unit of work for one person and one Space, at most 100 reads and 30 seconds; open a new one for each page, request or poll.
- A managing app's authorizer is asked about the session (`{namespace}.readSpace`) and about each read in it by that read's usual method. Each distinct method is checked again on close.
- Records written by a sync that lands during a session can appear in later reads of it and not in earlier ones, as between two separate calls. The check is about access, not a snapshot of content.

**The authority's own Spaces in one transaction (`snapshot`).** For trusted code that decides for other people from the authority's records (a groups index): up to four Spaces of one authority, what is known of each (generation, writer clock, rewrite count, `authoritySyncedAt`, credential expiry, whether the authority's repo has a whole checkpoint, failures, one named person's live grant and revocation count), exact records by key and pages of up to 200, plus up to four statements of the caller's own, as one database call. It answers where the authority's own reads answer and returns null for a Space where they would not (not synced, paused, hidden, mid-rewrite, turned down by its type), with none of its records. It decides nothing about any person. A Space type takes part only with a `storedInSnapshot` rule, the statement and verdict that stand in for `allowStored` inside the transaction; without one, or on a database that cannot read several statements as one, the call fails with `SnapshotUnsupported`. Pages continue by an exact seek (`after: { timeUs, uri }`).

Which databases can: **D1**, whose `batch` is a transaction that returns rows, and any `Database` with a `readBatch` method, which promises one read transaction on one connection. The SQLite adapter has it from `@atmo-dev/contrail` **0.42.0** (`BEGIN`, every statement, `COMMIT`, with nothing awaited in between and a rollback on error), so a commit by another connection or process between two statements is not seen. With an older core the SQLite adapter has no `readBatch` and `snapshot` is `SnapshotUnsupported` there: statements run one after the other are not a snapshot, and none is pretended. PostgreSQL and PGlite are unsupported. A lease or credential that ran out while the snapshot was being read is reported as absent (`lease: null`, `credentialExpiresAt: null`), not as it stood when the read began.

`getSpaceFreshness({ userDid, space })` returns `{ generation, authoritySyncedAt? }` under the same check as `getSpaceState`, without reading writers, failures or the credential.

### Reading a public Space without a person

```ts
await runtime.authorizeSpace({ space, wait: true }); // no userDid, no delegation
await runtime.getSpaceRecord({ space, collection, uri });
await runtime.getSpaceBlob({ space, uri, cid });
```

For a public group's name and picture. It works only when the authority issues a credential without a delegation token (which a PDS or group host does only for a Space that does not gate on the account) **and** the verified published policy says `publicRead: true`. Managed Spaces are never read this way. The grant lasts `accessLeaseMs`, never past the credential, and is not renewed in the background: call `authorizeSpace({ space })` again when `getAccess({ space }).read` is false. When the Space stops being public, the next pass or anonymous authorization ends it. Every refusal on this path is the same `Forbidden`, whether the Space is missing, private, managed or not synced here. Confirmed loss of public access withdraws anonymous reads, not people's grants. An outage is `unavailable`, not a refusal. A public grant does not let a person in; each person still needs their own. Anyone a public page serves can make this service start syncing a public Space this way, so rate-limit the route that calls it.

**Anonymous read readiness (behavior change):** direct list, get and blob reads can include other writers. They require a complete writer listing with matching verified checkpoints and a final authenticated public-policy check. The `com.atproto.space.policy/self` CID must match the one in the authority's verified repo, even if the app does not project the policy collection. Every visible writer advance, recovery or removal invalidates direct reads in the same transaction, including a member syncing their own write. The caller must reauthorize to serve the new edition. Reads check the same approved writer set before and after the query. A previously approved, unchanged edition can remain readable until expiry or a known refusal. This is separate from the authority-only snapshot below.

Use `authorizeSpace({ space, wait: true })` when reauthorizing. Without `wait`, anonymous catch-up uses `ctx.waitUntil` rather than sending credentials or approval rights through a queue. Neither call alone proves readiness: `accessExpiresAt` on the attempt is an upper bound. Only `getAccess` reports the served grant and its approved expiry; handle `Forbidden` on reads. Each direct renewal checks the complete listing and publishes its own expiry only after final verification. A pending or failed attempt cannot extend the previous grant, and superseded attempts cannot publish. Existing direct grants need fresh authorization after upgrade. A confirmed public refusal (including an anonymous deletion probe that returns `SpaceNotFound`) or a verified nonpublic decision fences both direct and scheduled grants in the same generation. It does not imply deletion or revoke a person's lease. A refusal of one person's delegation alone is not a public-policy decision.

**How fast a removed member loses access.** A grant lasts `accessLeaseMs` (default 15 minutes) from the moment the authority accepted the person's delegation, and never past the expiry of the credential that exchange returned. The reference PDS issues credentials for 10 minutes (the protocol allows up to an hour), so against it the effective default is **10 minutes**; set `accessLeaseMs` lower for a tighter bound. A Space type may set its own `accessLeaseMs` (`spaceTypes[type].accessLeaseMs`), which takes the application's place for Spaces of that type, grants and public snapshots alike. Until it lapses the projection is served to them without asking anyone, which is what makes reads fast. So:

- Someone removed **by another application** can read this service's copy until their grant lapses, at most that long after their last authorization. They see nothing newer than the projection holds, and when the grant lapses the next `authorizeSpace` is refused. A refusal deletes that person's grants for the Space, the one still running and any that had run out, so the Space is no longer listed for them with `includeLapsed`. An authority that could not be reached deletes nothing.
- Someone removed **by this application** should lose access at once: call `runtime.revokeAccess({ userDid, space })` after `removeSpaceMembers`. A revocation is recorded, so an `authorizeSpace` for that person already waiting on the authority cannot save a grant after it (`Forbidden`, `refused`).
- For a page that needs a tighter bound than the rest, compare `getAccess().grantedAt` with your own limit and call `authorizeSpace` again first. `accessLeaseMs: 1` gives a check on every read, at the cost of two requests each time.
- Removing a member also removes them from the authority's writer set; their records leave the projection at the next sync (`#repoRemoved`), or immediately with webhook notifications.

`wait: true` on `authorizeSpace` and `syncSpace` waits for the reconciliation attempt, not a guarantee of freshness. A busy writer or an exhausted deadline can leave earlier data readable. For a strict authenticated read, call `authorizeSpace` with `userDid`, `wait: true` and `verifyWriters: true` and require `writersVerified === true` before reading. This forces a full listing and checks that every listed writer matches its verified checkpoint, including the authority, with no pending failures. An incomplete attempt returns `writersVerified: false`, as does a missing or invalid issued `spaceRev` or a malformed revision in the listing. The listing must reach at least the revision issued to this caller. If the Space is deleted and rediscovered during authorization, retry with a fresh delegation. Calls without all three options omit the field. Verification does not lock the projection against subsequent changes.

**After one's own write**, call `syncSpace({ userDid, space, repo: userDid, wait: true })` once the person's server has answered. When `repo` is the caller's own (or the Space owner's, or the caller is the owner) and that writer is already synced here, only their repo is read (`listRepoOps`, falling back to its archive), with the same MAC, LtHash and Lexicon checks as any sync: no writer listing and no policy read. The authority is not asked whether the writer is still in the Space, and the Space checkpoint does not move; the rest of the Space follows on its own schedule (started in the background if it is due). Anything else (another writer, one not synced here yet, a busy writer, a Space-level failure) takes the full pass, all within one 25-second budget. Two consequences:

- `wait: false` always queues a full pass. To sync only the writer in the background (an optimistic page), call `syncSpace({ ..., repo, wait: true })` inside `waitUntil`.
- After changing a Space's policy or removing a member, call `syncSpace({ userDid, space, wait: true })` **without `repo`** (and `revokeAccess` for the person removed): that runs the full pass now, which applies removals and the policy.

There is no way to put a record into the projection before its writer's host serves it: see [`own-writes.md`](./own-writes.md).

DID documents are kept for five minutes across `integrated()` calls of one `createSpacesWorker` (at most 1024), so creating a runtime per request costs no identity lookups. A kept document can name a host the account has since left. So before an answer from a host deletes, pauses, drops a credential or grant, or hides a writer, the DID document is fetched again; if the account moved, its new host is asked once and its answer counts. A DID that cannot be resolved then counts as an outage, never a refusal.

### Durable public watches (opt in)

For small public Spaces whose authority publishes the records to serve, separate **desired state** from **local reads**. Configure the allowed Space type, policy/authority hook, strict Lexicons, collections and `protocol.hostFor` as usual. Only trusted application code should choose the Space. Do not expose watch controls or arbitrary addresses over HTTP.

```ts
// A trusted seed job; safe to repeat on the same DB before each cron pass.
await runtime.follow({ space, mode: 'public', refreshMs: 300_000, maxAgeMs: 600_000 });
// Forward the existing worker.scheduled(controller, env, ctx) from a minute cron.

// Later, including in another isolate. No outbound requests or sync on read.
const snapshot = await runtime.getPublicSnapshot({
  space, uris: [`${space}/${authorityDid}/${collection}/self`],
});
if (snapshot) {
  const { generation, checkedAt, expiresAt, records } = snapshot;
  // records[0]?.value; validate the application shape before serving.
}

// When retiring that seed, stop seeding it and call:
await runtime.unfollow({ space });
```

To run cron **only for durable public watches**, set `scheduledReconcileMode: 'public-only'` on `createSpacesWorker`. This selects all due `follow` jobs in the database, not just those seeded this tick. It skips ordinary jobs entirely, including retries, credential renewals and direct anonymous watches, even with spare capacity. Requests, notifications and Queue messages still run normally. This is job selection, not storage isolation: a followed Space still shares its writer projection with other readers of that Space, so a pass can update records, trigger invalidations and fence direct reads.

- `follow` persists intent before the first connection, not permission. Intervals are positive safe integers in milliseconds with `refreshMs <= maxAgeMs`. Identical calls preserve backoff and work in flight. Changing either interval invalidates the edition and schedules a fresh pass. No timers run in a request: forward `scheduled`. Both modes use the same oldest-due-first limit (default 5, max 50) and 25-second start-work budget, not a hard timeout on in-flight I/O. In the default `'mixed'` mode ordinary reconciliation and public passes share this budget; a Space with both sponsors can use two slots. Failures back off from one minute to an hour. An interrupted attempt can be reclaimed after 90 seconds.
- Each pass asks for a **new delegation-free credential**, checks the authenticated published policy including `publicRead: true`, then uses existing writer sync and recovery with a full writer listing. No managed Spaces, OAuth sessions, private sponsorship, `renewCredential`, webhook registration or persisted public-watch credential. This is a separate **snapshot-only** lease: it never authorizes `getAccess`, normal queries, blobs or any person. Existing direct authorizations and their schedules remain independent. Stop serving on refusal; on an outage a previously complete, unchanged edition may remain readable only within its original expiry. External revocation is not instantaneous.
- `getPublicSnapshot` takes 1–20 exact, allowed, authority-authored record URIs in one Space. It returns `null` without a live complete edition, including while pending, after known incomplete refresh, denial, unfollow, generation change, or expiry. Readiness requires the authority writer, its exact verified policy CID, and matching verified revision/hash checkpoints for the full listing, with no pending writer failures. Malformed pagination and interrupted listings invalidate the edition. Public passes leave ordinary sponsor status and cursors alone: an idle watch stays idle and a paused watch needs ordinary resumption. After 72 hours without a complete public edition a complete nonempty listing including the authority can repair missing writers. The clock starts even on an interrupted first pass and survives unfollow/refollow. Listings follow continuation cursors even on empty pages; a cursor cycle is incomplete, not evidence to prune. Reads check generation, edition and authority checkpoint again before returning; retry later on `null`. `records` is ordered like `uris`, each entry shaped like `getSpaceRecord().record` or `null` for no projected row (not proof that an upstream value is absent). No writer list, references, or cross-writer transaction. Large Spaces that cannot finish a full pass within budget may never become ready.
- ISO `checkedAt` is the start of the successful pass. `expiresAt` is capped by credential expiry, `accessLeaseMs` and `maxAgeMs`. Refresh is due by `refreshMs` or sooner to leave a margin of one third of the lifetime, up to two minutes. Choose cron frequency and capacity accordingly; no freshness guarantee after overload. Enforce any app-owned host/directory validity separately and do not cache beyond the authorization check.
- `unfollow` stops this watch and revokes its snapshot lease, including pending work. It does **not** delete shared plaintext projection data, revoke other grants, or replace app retention controls. Confirmed Space deletion retires the watch; a hidden generation still requires explicit rediscovery through the existing person-authorized flow. Missing writers, outages or ambiguous refusals are not deletion.

**Upgrade (within the current storage layout only; a 0.6.x database is refused, see [Storage layout](#storage-layout-no-upgrade-from-06x)):** initialization adds `spaces_public_watches`, its due index, `spaces_anonymous` (generation-scoped revocations and policy checkpoint evidence) `spaces_writer_clock` (writer-set token and GC timing) and `spaces_direct_grants` (separate pending attempt and approved edition/expiry) with `CREATE IF NOT EXISTS`. No destructive migration or automatic follows. Existing authority checkpoints without policy evidence require verified STAR recovery on their next public sync. Upgrade all readers and cron/queue workers against the same primary database before seeding, so all processes honor denial fences. Existing consumers need no call changes; typed mocks implementing `IntegratedSpacesRuntime` must add the new methods. Adding a projection collection to a previously checkpointed Space is a separate schema/reindex operation: `follow` does not replay unchanged repos. Keep this table and its backups isolated with the rest of the Spaces data.

### Spaces a person can read

```ts
const { spaces } = await runtime.listSpaces({
  userDid,
  spaceType: 'events.example.privateEvent', // optional
  includeLapsed: true,   // also Spaces whose grant ran out, and paused ones: read: false
  includeInvited: true,  // also Spaces whose stored member list names them: read: false
});
// [{ uri, authorityDid, type, read, status }]
```

`status` is `active`, `idle` or `paused`. **Idle**: nobody renewed the Space's credential (no `renewCredential`, or it returned null). That is not a refusal: its verified data stays, people with a live grant keep reading it, it stays listed, and the next `authorizeSpace` or renewal makes it active again in the same generation. A quiet event therefore stays in "your events". **Paused**: its authority refused, or its policy failed. It is listed only with `includeLapsed`, never readable by non-owners, and retried by cron with backoff (one minute doubling to an hour) while a credential is at hand; a retry succeeds only when the authority accepts it and the policy verifies.

Without the two flags only Spaces the person can read right now are listed. With them a "your events" page can list Spaces from local state alone and authorize each one when it is opened. `read: false` entries are hints, never access: `authorizeSpace` decides. `includeInvited` is how someone added by handle finds a Space before they have written in it; their own PDS's `listSpaces` (`listAccountSpaces` in `/consumer`) lists only Spaces they own or wrote in, and keeps ones they were removed from. The hint comes from the owner's last `listSpaceMembers` reading, so it needs the owner to have opened the Space here, and it can be stale.

### Member lists

```ts
const { members, capped, fetchedAt } = await runtime.listSpaceMembers({
  session: ownerSession, // the owner's own authenticated session
  space,
  maxAgeMs: 60_000,      // default; pass 0 after changing members
});
```

A PDS shows a memberspace's member list to its owner only, unless the policy sets `publishMembers`. This is how a host sees members who have not written yet. It is read with the owner's own session, stored beside the projection, and served to the owner alone. Up to 1000 members. Not available for managed or authority-decided Spaces: ask the managing app or the group host.

### Blobs

```ts
const { bytes, mimeType } = await runtime.getSpaceBlob({
  userDid, space,
  uri,   // the record that cites the blob
  cid,
  maxBytes: 5 * 1024 * 1024, // default and maximum 10 MiB
});
```

After the same per-person check as a record read, the blob is fetched from its writer's host with the Space's sync credential and checked against its CID. The citation is only taken from a whole copy: if a rewrite of the Space began after the check (finished or not), or the writer's own checkpoint is incomplete, no host is asked. After the fetch the person is authorized again exactly as for a batch of records (same generation, grant, revocation count and `localAccess` evidence, no rewrite since); a read without a person needs the same public edition and no rewrite. A failure there is `Unavailable` or `Forbidden` and no bytes are returned. Only a CID the projected record cites is served, and `mimeType` is the record's, never what the host sent. Serve it from your own route with `cache-control: private` and your own allowlist of media types. Blobs are not stored: each call is one request to the writer's host, and it needs a live sync credential (supply `renewCredential`, or the person's `authorizeSpace` renews it).

### Naming people

```ts
createSpacesWorker({
  // ...
  people: {
    // Names the app already has, read without fetching anything. Optional.
    lookup: async (dids, { env }) => {
      const found = await resolveProfiles(env.DB, publicConfig, [...dids], { indexedOnly: true });
      return Object.fromEntries(Object.entries(found).map(([did, [entry]]) => [did, {
        handle: entry.handle ?? undefined,
        displayName: (entry.value as { displayName?: string } | undefined)?.displayName,
      }]));
    },
  },
});

const people = await runtime.namePeople(dids); // { [did]: { did, handle?, displayName?, avatar? } }
```

`namePeople` names DIDs found in private records from, in order: names stored beside the private projection (`spaces_people`), the application's `lookup`, and each person's own public profile on their PDS. A handle is returned only if it resolves back to the DID. It writes to the private tables only. **Do not point `lookup` at a read that writes to the public index**: Contrail's default `resolveProfiles` fetches and stores a missing profile, which would record there who appears in private Spaces. Use `{ indexedOnly: true }`. What it does reveal: the person's PDS and the handle's host see a request from this service, as for any public profile page. At most 200 DIDs per call; people not found within `timeoutMs` (default 3 s) come back with their DID only.

Cloudflare bindings:

- `DB`: D1 database (private tables are separate from all public projection state)
- `SPACES_CREDENTIAL_ENCRYPTION_KEY`: 32-byte base64 secret
- optional `SPACES_QUEUE`: background reconciliation; `waitUntil` is the local fallback
- optional `SPACE_SUBSCRIPTIONS`: Durable Object invalidation hub

### Background sync credential and webhook notifications

A sync credential defaults to a 10-minute lifetime (at most one hour). By default the Space goes idle when it expires, until some user calls `authorizeSpace` again. To keep syncing while nobody is active, supply `renewCredential`:

```ts
renewCredential: async ({ space, viewerDid, authorityDid }, { env }) => {
  // Whoever authorized last, then the owner. `viewerDid` is undefined once the
  // stored credential has expired, so without the fallback the Space would
  // pause after any gap longer than a credential's lifetime.
  for (const did of new Set([viewerDid, authorityDid])) {
    if (!did) continue;
    const session = await restoreAppSession(did).catch(() => null);
    if (!session) continue;
    try {
      return { userDid: session.did, delegation: await getDelegationToken(session, space) };
    } catch {
      // Signed out, or no longer let in: try the next one.
    }
  }
  return null; // nobody can mint: the Space goes idle
},
```

It is called when the stored credential is missing or within `credentialRenewalWindowMs` (default five minutes) of expiry, or during reconciliation when notification registration needs renewal or the authority PDS changed. Returning `null`, or a refusal or token problem for that person, makes the Space idle; throwing is treated as transient and retried with backoff. With the hook, cron also retries idle Spaces. A refused renewal does not discard a credential that is still valid. Renewal never creates or extends a user's read lease.

**More than one sponsor (`renewCredentialAttempts`, default 1).** By default a delegation the authority refuses ends the renewal. With a higher number, the refused sponsor loses their read grant for the Space and `renewCredential` is called again with `refused`, the DIDs turned down so far in this renewal, so it can pick someone else. It ends when the hook returns null, names someone already refused, or the number of attempts is reached.

Webhook notification registration (`notificationRegistration: "enabled"`, default `"disabled"`, also accepts `(env) => "enabled" | "disabled"`) is opt-in because `authorizeSpaceSync` confirms new registrations synchronously via `POST {service.endpoint}/xrpc/com.atproto.space.confirmRegistration` (requiring `service.endpoint` to be reachable by the PDS and routed to `spaces.fetch`). Because the PDS consumes a single-use delegation token before calling `confirmRegistration`, `authorizeSpace` cannot retry the same delegation after `RegistrationNotConfirmed`; keep registration `"disabled"` in local development or unreachable environments. During background renewal (`renewCredential`), a `RegistrationNotConfirmed` logs a warning, mints a fresh delegation, and retries once without `notify` so sync availability survives webhook outages. Incoming `confirmRegistration` and `notifySpaceUpdate` deliveries authenticate with a stateless HMAC-SHA256 token derived per `(spaceUri, generation)` from `SPACES_CREDENTIAL_ENCRYPTION_KEY` (no database writes occur before PDS authorization succeeds).

Forward the app's scheduled and Queue events to the Spaces handler and route its PDS callbacks through `fetch`. One scheduled run starts at most `scheduledReconcileLimit` due jobs (default 5, at most 50) within 25 seconds. With ordinary reconciliation only, each Space wants a pass every `reconcileIntervalMs` (default 5 minutes), and its webhook registration expires with its credential (10 minutes from the reference PDS). So a cron trigger once a minute keeps about `limit × 5` Spaces fresh in the background: 25 by default, 250 at the maximum. Past that, registrations lapse and a Space is brought up to date when someone opens it (`authorizeSpace` reconciles) rather than within a second of a write. Use a Queue (`SPACES_QUEUE`) and a higher limit for more.

**Logs.** The package's log lines name an operation, an error code or class, and counts. They never contain a DID, a Space URI, a record or an upstream error message. Pass `logger` to send them elsewhere. Errors thrown to the application do carry the PDS's own code and message: do not log those whole.

A connection failure or timeout while reading the authority's published policy backs off like any outage and leaves the Space active. Only an answer that arrives and fails verification pauses it. OAuth refresh tokens stay in the app. Credential tokens and their binding keys are encrypted at rest; the private projection and its backups contain plaintext. **Spaces are access-controlled, not end-to-end encrypted.**

Independent work bounds (defaults shown):

```ts
syncBudget: { maxIncrementalOperations: 50, recoveryBatchSize: 50 },
maxRepoStarBytes: 16 * 1024 * 1024,
```

A writer with more than `maxIncrementalOperations` (up to 1000) new operations is recovered from its full `application/vnd.dasl.star` archive instead. Incremental operations and their checkpoint commit in one batch, so keep this near the default on runtimes with small transaction limits. An archive download is bounded by `maxRepoStarBytes` and by a 20-second wait for headers and for each chunk, not by a total duration.

Synchronization authenticates each MAC-bearing response with a fresh HPKE P-256 KEM exchange, verifies `commit` MACs on every `listRepoOps` page, validates STAR archives completely, validates records strictly against the pinned Lexicons (`at:space/...` URIs, datetimes, formats), and checks whole-repo LtHash state before committing private records. Schema-invalid current records are excluded from the private projection: an authenticated invalid update retracts the previous visible value and its derived state while atomically retaining its source CID/revision and advancing the checkpoint. There is one stored copy of each record. A full recovery is verified completely before a row changes, then writes only what differs from that copy: in one transaction with its checkpoint when the difference is at most `recoveryBatchSize` writes and removals, otherwise in bounded chunks. Before the first chunk it records the writer as incomplete; until the final checkpoint every read of that Space fails with `Unavailable` (`outcome: "unavailable"`; a person without a grant still gets `Forbidden`), nothing is decided from its records, and the next sync recovers in full again, never incrementally. A recovery that fails before its first write (a bad MAC, an unreachable host) leaves the copy and its checkpoint as they were.

### Storage layout: no upgrade from 0.6.x

**If upgrading from 0.7.x, also start with a fresh database.** The projection key now joins the Space URI and generation with `#` instead of a NUL. The table definitions still match on SQLite and D1, so initialization cannot detect the old keys. Projected rows and encrypted credentials under those keys will no longer match. Authorize each Space again to register its new webhook token. Until then the PDS sends the old token and receives 403.

**This overrides every "no migration" and `CREATE IF NOT EXISTS` note elsewhere in this document.** Databases written by 0.6.x and earlier kept staged writer generations (`partition_generation`, `visible_writer_generation`). This version does not convert them: initialization throws `SpacesStorageLayoutError` before creating or changing anything (a runtime call fails with `Unavailable` and that error as its `cause`).

- **Upgrade:** bind a new, empty private database and authorize the Spaces again. There is no in-place conversion, and none should be written: staged rows read as current would publish generations that were never made visible.
- **Do not carry anything over** by hand: not records, checkpoints, read grants, credentials, proofs, pins or certifications. Each is evidence about the old copy. People authorize again; applications certify again.
- **Roll back** by deploying the previous version against the previous database, which is left untouched. Keep that code and database as a pair until the new one is verified. The previous version cannot read a database created by this one, and the two must never run against the same database.
- Session storage, keys and anything else outside the Spaces tables are not part of the layout and stay where they are.

### What a deletion leaves behind

Deleting a record removes its **value** from the projection (and from full-text search and counts) in the same transaction. It does not remove the fact that the record existed. `isolated_record_versions` keeps one row per record address as a tombstone: the Space and generation, the record URI (which names the writer's DID, the collection and the record key), the CID of the value that was deleted where it was known, the writer's revision and cursor, and when it was indexed. Sync needs it to refuse a replayed older write, and a full recovery leaves tombstones in place.

- A tombstone lasts as long as that writer is in that Space generation. It goes when the writer is removed from the Space (`removeWriter`, a confirmed `RepoNotFound`), when the generation is purged (confirmed `SpaceDeleted`, rediscovery), or when the database is dropped. Nothing expires it by age, and re-creating the record replaces it.
- So this package does **not** provide immediate or complete erasure of one record: after a delete the database, its backups and any point-in-time recovery window still say that this person wrote a record of this type at this address in this Space, and with what CID. Do not promise otherwise to users. Removing a writer or purging a Space is a different operation from deleting a record.
- Plan for it: the table grows with every address ever written, not with what is currently held (a busy Space with short-lived records grows without bound until a writer or the Space goes); backups and D1 Time Travel keep deleted values for their own retention on top; and an application with a hard erasure duty has to remove the writer or purge the Space, and age out its backups, itself.

### Cleaning a record before validation

A record the pinned Lexicon refuses is left out whole. To keep it and drop only the part the Lexicon refuses (an event whose pictures a newer calendar Lexicon rejects, say), give that collection a `prepareRecord` hook:

```ts
createSpacesWorker({
  // ...
  prepareRecord: {
    // Your own function: returns the event without the pictures it refuses.
    'community.lexicon.calendar.event': (event) => withoutRefusedPictures(event),
  },
});
```

It runs on every sync path (incremental operations and full recovery), on a copy of the author's record, after that record's CID has been checked against the authenticated repo and before strict validation. Return the value to project, or `null` to leave the record out. The hook may only **remove**: an object may drop keys, an array may drop items, a kept array item may itself drop keys (a picture losing its `alt`), kept items stay in their order, and every value kept must be exactly as the author wrote it. A hook cannot add or change a key or value, so it cannot point a strong reference somewhere else or cite a blob the author did not. A result that does anything else is treated as a failure. The hook is synchronous: it runs inside a writer's sync, which has no time to wait on it, so a returned Promise is a failure too. The returned value is still validated strictly; if it fails, the hook fails, or the hook throws, the record is left out as an invalid one is. Collections without a hook behave as before, and a hook that returns the record unchanged changes nothing.

What the projection holds for a cleaned record: `record` is the cleaned value, and `cid` stays the **author's source CID**, so strong references to it (an RSVP's `subject`) still match and the repo checkpoint (LtHash, commit, revision) is the author's repo, unchanged. The cleaned value no longer hashes to that CID, so a reader cannot re-verify it against `cid`; sync verifies every source CID itself before the hook runs, and Contrail's own CID re-check is skipped only for batches that hold a cleaned value. A blob the hook removed is no longer cited by the projected record, so `getSpaceBlob` will not serve it. The hook affects private projections only. It runs when a record is synced: a changed hook applies to stored records at their next update or full recovery, not at once.

### Failure handling

A writer's host is authoritative for that writer's repo and nothing else.

| Signal | From | Effect |
| --- | --- | --- |
| `SpaceDeleted`, access refusal | the authority's host | Purge, or pause |
| `CredentialRevoked` | the authority's host | Drop that credential and its person's grant; the Space goes idle |
| `CredentialExpired` and other token codes | the authority's host | The credential is dropped and the Space goes idle until a new one |
| any of the above | another writer's host | Checked with the authority (`listWriters`) first. If it does not agree, only that writer is marked failed |
| bare 401/403, HTML pages, 5xx | any host | An outage: back off, keep data and grants |
| `RepoTakendown` | a writer's host | That writer's records are hidden (fenced atomically); restored by full recovery on reinstatement |
| `RepoNotFound` | a writer's host | Refreshes the writer's DID document once to handle recent PDS migration; if still `RepoNotFound` on the current host, treated as an empty repo and cleared cleanly |
| `RepoDeactivated`, `RepoSuspended`, unreachable host, oversized or unverifiable repo, missing KEM key | a writer's host | Verified records are kept; the writer is retried later |
| `RepoTakendown` / `RepoDeactivated` | the authority's host | The Space is suspended, not deleted: data is kept and reconciliation backs off |

A failed writer backs off from one minute, doubling to an hour, never blocks the other writers in the Space, and shortens `nextReconcileAt` to its earliest due retry. A Space whose reconciliation fails backs off on the same schedule. `syncRepo` resolves with `{ outcome, catchUp }` and throws only for Space-level failures.

### Reconciliation, writer lifecycle, and notifications

Each pass calls `com.atproto.space.listWriters` for writers updated since the last processed `spaceRev` (handling both `#repoWrite` and `#repoRemoved`), plus writers on the retry list. A full listing runs when no checkpoint exists, every `fullReconcileIntervalMs` (default one hour), and whenever `lastReconciledAt` is more than 72 hours old (pruning GC'd writers missing from that full listing, while refusing to mass-wipe if the listing unexpectedly reports zero active writers while local writers exist). The checkpoint advances page by page, so an interrupted pass resumes where it stopped and is due again immediately. For a person, `authorizeSpace` with both `wait: true` and `verifyWriters: true` always starts a full listing. Otherwise it skips a redundant reconcile when the watch is already active at or past the `spaceRev` returned by `authorizeSpaceSync` and has no pending writer failures. Direct anonymous approvals always check the complete writer set.

Incoming `com.atproto.space.notifySpaceUpdate` deliveries dispatch by exact `update.$type`:
- `com.atproto.space.defs#repoWrite`: skips already-applied revisions in one local read, advances contiguous `spaceRev`, triggers catch-up on gaps, and re-reads behind hosts after 0.3s and 1s.
- `com.atproto.space.defs#repoRemoved`: skips stale notices whose `spaceRev` is already at or behind the checkpoint, acquires the writer's sync lease, and removes its local projection atomically with a transactional lease fence.
- `com.atproto.space.notifySpaceUpdate#spaceDeleted`: confirms deletion with the authority via `authorizeSpaceSync` (no delegation token required) and purges only on an authoritative `SpaceDeleted` response.
- `com.atproto.space.notifySpaceUpdate#registrationExpired`: reauthorizes with `renewCredential` (catching up if `spaceRev` is ahead) or rejects with HTTP 400 to unregister cleanly when stopped.

## Invitations

```ts
import {
  createSpaceInvitations, invitationLexicon, invitationUrl,
} from '@atmo-dev/contrail-spaces/invitations';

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

This is an early implementation targeting the pinned protocol directly. There are no legacy schema migrations, credential conversions, or upgrade-time reauthorization steps — recreate local dev databases on schema/URI updates.

## Validation and remaining gates

```sh
pnpm --filter @atmo-dev/contrail build
pnpm --filter @atmo-dev/contrail test
pnpm --filter @atmo-dev/contrail test:built
pnpm --filter @atmo-dev/contrail-spaces typecheck
pnpm --filter @atmo-dev/contrail-spaces test
pnpm --filter @atmo-dev/contrail-spaces build
pnpm --filter @atmo-dev/contrail-spaces test:workerd
```

The local workerd smoke exercises real signatures, HPKE KEM, published-policy record verification, STAR/MAC verification, and isolated D1 initialization without contacting any PDS. It is not a real two-account integration test.

**Evidence.** The storage and read-session tests run on PGlite. PostgreSQL server tests cover concurrent initialization and checkpoint hashes. Mocked unit tests; real cryptography in local workerd; and `apps/private-status` on a disposable Snowglobe network of two released PDSes (`@atproto/pds` 0.6.0, `@atproto/space` 0.1.0) with real sign-in and consent, an owner, a member on another PDS, an outsider, member removal, Space deletion and recreation, in Node and as a built Worker in workerd with webhook notifications and the cron trigger. The Snowglobe run also lets a quiet circle's credential lapse with nobody signed in: it goes idle, stays listed, and the member's next visit resumes it in the same generation. **Not verified:** any production PDS, a real Cloudflare deployment, Queues, the Durable Object subscription hub, managed Spaces, authority-decided Spaces and reads without a person against a real host (unit tests only), `getSpaceBlob` against a real PDS, invitations against a real PDS, and load.

Not shipped yet: RSVP application routes/editor/RSVP wiring, and deployment. Left out on purpose, each with what it would take:

- **Background renewal of ordinary `authorizeSpace({ space })` grants**: the next explicit authorization renews them. The opt-in public watch above is for snapshot reads only.
- **One record read live, outside the projection** as a product API: `getVerifiedSpaceRecord` exists as a low-level export; there is no per-person wrapper.
- **A standalone service** that other applications call over HTTP with service auth. Removed: every application embeds the package in its own Worker.
- **Storing blobs**, thumbnails, or range requests.
- **Member lists for managed and authority-decided Spaces**, lists past 1000 members, and pending invitations as a list.
- **Private feeds, labels** (`com.atproto.label.record` / `!takedown`), arbitrary private SQL, queries across Spaces (one query reads one Space), combined public/private pagination, app-attestation allowlists.
- **Retention**: nothing expires a Space nobody opens any more, and nothing expires the tombstones of deleted records ([What a deletion leaves behind](#what-a-deletion-leaves-behind)). Purging happens only on confirmed deletion.
