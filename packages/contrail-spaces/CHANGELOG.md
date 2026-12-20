# @atmo-dev/contrail-spaces

## 0.9.1

### Patch Changes

- 2938fcd: Reduce D1 calls when opening or renewing access to a public Space without a session. Renewal still checks the published policy and the full writer listing.
- 1298bd7: Expose `worker.storageReady(db)` so storage extensions can check the existing layout validation for the exact database binding without starting initialization or issuing additional queries.

## 0.9.0

### Minor Changes

- 409f8e5: Run Spaces on PostgreSQL with `BYTEA` checkpoint hashes, a `BIGINT` revocation counter and concurrent schema initialization. Space projection keys now join the URI and generation with `#` instead of a NUL, which PostgreSQL text cannot hold. Groups supports Spaces 0.8 and 0.9, but still requires D1 or SQLite for snapshots.

  Upgrading Spaces to 0.9 requires a new, empty private database even on D1 and SQLite. Writer format v5 rejects v4 before writes because stored rows and encrypted credentials use the old key. Reauthorize each Space to rebuild its projection and re-register any webhooks. Until then the PDS sends the old token and notifications are refused.

## 0.8.0

### Minor Changes

- 60728b0: Use a new empty isolated projection (writer format v4) and matching builds. Preserve the previous database and compatible Worker for rollback, including denial, pending-write and recovery evidence. Do not copy access grants or replay writes.

  Spaces drops managed policies and manager endpoints, the invitation entry, subscriptions, durable public follows and snapshots, optional writer completeness mode, and repeated renewal attempts. Configure `notificationEndpoint` instead of service discovery for PDS callbacks. Direct anonymous grants, single-account renewal, verified writer sync and `prepareRecord` remain. Snapshot lists now accept `filterIn` by exact URI or an indexed field.

  Groups stops recording visits and renewing credentials with other people's sessions. Use the active visitor for recovery. Replace `roles()` and `takedowns()` with the authorized view and `takedowns: true` on `read()`. There is no `ownTypes` exemption. Use `changed` with the active writer's delegation when accepted content needs cold read-back.

## 0.7.0

### Minor Changes

- cf25f60: `getSpaceState()` also returns `authoritySyncedAt`: when the authority's own repo in the Space was last known read to the end. It moves only at the end of a pass that read the writer listing to its end with nothing left unfinished and no failure pending for that repo (as of the pass's start), or on an authorization that found nothing written since. `lastSyncedAt` keeps its meaning (a pass ended, finished or not). One small table is added (`spaces_authority_sync`, `CREATE IF NOT EXISTS`); nothing else changes for existing applications.
- cf25f60: `getSpaceBlob` no longer takes a citation from a copy that is being rewritten: if a rewrite of the Space began after the access check, or the writer's checkpoint is incomplete, no host is asked, and after the fetch a person is authorized again as for a batch of records (a read without a person needs the same public edition and no rewrite). A `checkLeases` type's `localAccess` yes is not used once the lease it was told of has expired. No call changes.

  The README now states what a record deletion leaves behind (a tombstone with the record's URI, writer DID and prior CID, for as long as that writer is in that Space generation) and puts the 0.6.x storage layout refusal ahead of the older additive-upgrade notes.

- cf25f60: One stored copy per record, recovered in place. Staged writer generations and the visible-partition join on every read are gone. A full recovery is verified completely first, then writes only what differs from the stored copy: in one transaction with its checkpoint when that is at most `recoveryBatchSize` writes and removals, otherwise in bounded chunks. While a chunked recovery is unfinished the writer has no checkpoint revision, every read of that Space fails with `Unavailable` (`Forbidden` for a person without a grant), `localAccess` is not asked and is not shown the Space, and the next sync recovers in full, never incrementally.

  **Storage layout change.** A database written by an earlier version is not converted: initialization throws `SpacesStorageLayoutError` before creating or changing anything. Bind a new, empty database and authorize the Spaces again. To roll back, deploy the previous version against the previous database.

- cf25f60: Two options, both off by default, for applications that sync an authority's own access records (such as `@atmo-dev/contrail-groups` for group hosts).

  `localAccess` lets the application serve an authority-decided Space to a person who holds no live read grant, from what it already knows. It is asked only for a Space whose published policy the type's `authority` hook accepted, only for reads, and never for a read without a person. A yes is used only if every Space the hook read from through `context.stored` is still the copy that was loaded (same generation, no rewrite begun since): one more statement per decision.

  `renewCredentialAttempts` lets one credential renewal try more than one sponsor: a sponsor the authority refuses loses their read grant for the Space, and `renewCredential` is called again with the refused DIDs in `refused`.

- cf25f60: `snapshot`: one consistent, bounded read of up to four of an authority's own stored Spaces (facts, exact records, pages by exact seek, the caller's own statements) in one database call, for trusted code that decides for other people from those records. A Space type takes part with a `storedInSnapshot` rule. Supported on D1 (its `batch`) and on any database with `readBatch`, which the SQLite adapter has from `@atmo-dev/contrail` 0.42.0: one read transaction on one connection. Everywhere else, including the SQLite adapter of an older core, the call fails with `SnapshotUnsupported` and reads nothing. A grant or credential that ran out while the snapshot was read is reported as absent.
- cf25f60: A Space type can set its own `accessLeaseMs` (`spaceTypes[type].accessLeaseMs`). It takes the place of the application's `accessLeaseMs` for Spaces of that type: how long a read grant lasts after the authority accepted a person, and how long a followed public snapshot may be served. Unset by default; nothing changes for existing applications.

## 0.6.0

### Minor Changes

- 5414bcb: Add `verifyWriters` to `authorizeSpace`. Authenticated callers using `wait: true` can require `writersVerified === true` before reading. An incomplete reconciliation returns `false` even if an earlier pass succeeded. Other calls keep their existing response shape.

## 0.5.1

### Patch Changes

- cc850b3: Reduce D1 round trips on a fresh Worker by checking SQLite's schema once and running only unmatched `CREATE` statements. Existing databases need no manual migration.

## 0.5.0

### Minor Changes

- bd5626e: Batch exact reads with `getSpaceRecords` and page through matches on one indexed field with `listSpaceRecords({ filterIn: { field, values } })`. Both accept up to 80 strings in one Space and collection. Initialization adds a scoped URI index per isolated collection. Typed runtime mocks need the new method.

## 0.4.0

### Minor Changes

- af2a3ae: Set `scheduledReconcileMode: 'public-only'` on `createSpacesWorker` to run scheduled public watches without starting ordinary reconciliations. The default remains `'mixed'`.

## 0.3.0

### Minor Changes

- 24cd66f: Add opt-in durable `follow`, `unfollow` and `getPublicSnapshot` to the embedded Spaces runtime. Scheduled passes verify anonymous public access and complete writer checkpoints before publishing a bounded local snapshot. Initialization adds four tables and an index; no existing Space is automatically followed. Anonymous reads now require a matching verified policy CID in the authority's repo checkpoint. Reauthorize direct anonymous reads after upgrade or any writer change and allow STAR recovery for older checkpoints. Direct anonymous reauthorization publishes an expiry only after verifying the complete writer set, and uses waitUntil rather than queueing grant approval when wait is omitted. Update typed runtime mocks to include the new methods.

## 0.2.0

### Minor Changes

- 550ae94: Add `prepareRecord`, an optional synchronous, removal-only per-collection hook that cleans a private record before strict Lexicon validation, so a record whose one field the Lexicon refuses can be kept without that field instead of disappearing. Applied on incremental sync and full recovery; the projection keeps the author's source CID. Without a hook nothing changes.
- e1781bf: A memberspace Space type that states `publishMembers` in its `policy` now refuses a Space whose published policy differs (`PolicyMismatch`): at connection before it is watched, and at a later reconciliation by pausing it. Types that leave it out accept either value, as before.

### Patch Changes

- eeb7156: `/worker` also exports the `SpacePerson` and `SpacePeopleOptions` types, as the package root does.

## 0.1.1

### Patch Changes

- c9aed9c: Reading one's own write back is cheaper. DID documents are kept across `integrated()` calls of one `createSpacesWorker` (five minutes, at most 1024). Before an answer from a host deletes, pauses, drops a credential or grant, or hides a writer, the DID document is read again, and an account that moved is asked at its new host once. `syncSpace({ repo, wait: true })` for the caller's own repo or the Space owner's, already synced here, reads only that writer's repo, with the usual MAC, LtHash and Lexicon checks, and skips the authority's writer listing and policy read; the rest of the Space follows on its schedule. Call `syncSpace` without `repo` after a policy change or a member removal to apply it at once.

## 0.1.0

### Minor Changes

- 4eaa543: First regular release, `0.1.0`, on the `latest` dist-tag. No more `-alpha` prereleases; until 1.0 a minor version may change the API.

## 0.1.0-alpha.3

No code changes. Tested with `@atmo-dev/contrail` 0.41.0, which moves to `@atcute/lexicons` 3 and the other `@atcute/*` majors. Published to the `alpha` dist-tag instead of `latest`.

## 0.1.0-alpha.2

No code changes. The README names the published core release (0.40.0) instead of a branch, and installs this version. Also the first release published from CI with npm trusted publishing and provenance.

## 0.1.0-alpha.1

First published release, as a prerelease: the API can still change, and it has not yet run against a production PDS.

Syncs AT Protocol Spaces (private, access-controlled records on PDSes and group hosts) into isolated Contrail tables, and serves reads from them to each person only while the Space's authority lets them in. It is embedded in an application's own Worker: `createSpacesWorker(...).integrated(env, ctx)` for reads, `fetch` for the PDS callbacks, `scheduled` and `queue` for background sync. It also ships owner-side PDS helpers (`/consumer`) and reusable invitation links (`/invitations`). Targets the released `@atproto/space` 0.1.0 and needs `@atmo-dev/contrail` 0.40.0 or later.
