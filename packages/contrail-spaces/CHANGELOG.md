# @atmo-dev/contrail-spaces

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
