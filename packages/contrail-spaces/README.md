# @atmo-dev/contrail-spaces

Index private or shared Spaces on your server. Use [Contrail Groups](https://www.npmjs.com/package/@atmo-dev/contrail-groups) for `org.atgrp` membership and moderation. For a single direct PDS call, use `/consumer` without an index.

```sh
pnpm add @atmo-dev/contrail@^0.42 @atmo-dev/contrail-spaces@^0.9
```

Bind an empty private D1 or SQLite database as `DB` and a stable base64-encoded 32-byte secret as `SPACES_CREDENTIAL_ENCRYPTION_KEY`. Pass your authenticated OAuth session (`did`, `handle`) with read permission. This example reads an existing `com.example.notes` Space with a published private member-list policy. Replace the example type and Lexicon with yours.

```js
import { createSpacesWorker } from '@atmo-dev/contrail-spaces/worker';
import { getDelegationToken } from '@atmo-dev/contrail-spaces/consumer';

const collection = 'com.example.note';
const record = { type: 'object', required: ['text'], properties: { text: { type: 'string' } } };
const worker = createSpacesWorker({
  projection: { namespace: 'com.example', profiles: [], collections: { note: { collection, validate: true } } },
  lexicons: [{ lexicon: 1, id: collection, defs: { main: { type: 'record', key: 'tid', record } } }],
  spaceTypes: {
    'com.example.notes': { collections: [collection], policy: { $type: 'com.atproto.memberspace.policy' } },
  },
});

export async function notes(env, ctx, session, space) {
  const index = worker.integrated(env, ctx);
  const viewer = { userDid: session.did, space };
  if (!(await index.getAccess(viewer)).read) {
    const delegation = await getDelegationToken(session, space);
    await index.authorizeSpace({ ...viewer, delegation, wait: true });
  }
  return index.listSpaceRecords({ ...viewer, collection, limit: 20 });
}
```

Before creating extension tables, await `index.ready()`. Hooks that only have a database binding can use `await worker.storageReady(db)` to await this worker's existing layout check for that exact binding. It returns `false` if initialization has not started or failed, and never starts setup itself.

## PostgreSQL

On Node, pass `createPostgresDatabase(pool)` from `@atmo-dev/contrail/postgres` as `DB` with a dedicated private schema. Several processes may initialize the same schema concurrently. The storage and read-session tests run on PGlite; server tests cover concurrent setup and checkpoint hashes. PostgreSQL does not support `snapshot()` or Groups reads that depend on it. Use D1 or SQLite for those.

## Access and recovery

- The PDS owns writes and policies. The index stores verified plaintext records, checkpoints, grants and encrypted sync credentials, not OAuth sessions. Keep private reads, caches, logs and backups out of public indexes. Use `indexedOnly: true` for core profile lookups.
- `accessLeaseMs` defaults to one hour from authorization, capped by the issued credential's lifetime (often ten minutes). Reads never extend it. External removals can lag. After local removal call `revokeAccess` immediately and sync the full Space. Sync credentials alone never grant a viewer access.
- `wait: true` waits for an attempt, not every writer. After a successful write, call `syncSpace({ ...viewer, repo: session.did, wait: true })`. For missing, expired or revoked transport, authorize once with a fresh delegation, then retry the read, **not the write**. Withhold on refusal, request consent on `reauthorize`, retry outages later.
- Anonymous reads require separate authorization without a session and a verified public policy. Renewal checks the full writer listing even when the issued revision is unchanged. After renewal, recheck visibility and the exact record citation before `getSpaceBlob`. Serve only allowed media types, privately.
- To budget D1 calls, `tests/anonymous-cost.test.ts` measures one writer and three records on local D1: 28 binding calls to authorize and read, 5 to read again, 16 to renew and read after expiry. Schema initialization adds 4 calls on an empty database or 1 on an existing schema in this fixture. A batch counts as one call, but D1 still bills rows read and written by each statement. More writers, records, collections or application hooks can increase these counts.
- Optional callbacks: set `notificationRegistration: 'enabled'` and a reachable `notificationEndpoint`. Route `confirmRegistration` and `notifySpaceUpdate` under `/xrpc/com.atproto.space.*` to `worker.fetch`. See [private-status](https://github.com/flo-bit/contrail/tree/main/apps/private-status) for sessions, callbacks and scheduled renewal.

## Upgrade to 0.9

Writer format v5 requires a **new empty private database** for each projection, including D1 and SQLite databases created by 0.8 (v4). The projection key now uses `#` instead of NUL. Stored rows, encrypted credentials and webhook tokens depend on it. Initialization rejects the old layout with `SpacesStorageLayoutError` before writing anything.

1. Resolve pending writes, denials and quarantines. Preserve application state, keys and sessions. Keep the old Worker and its databases together for rollback.
2. Bind new, empty private databases. Never copy grants, credentials or checkpoints. Do not rename the old writer index.
3. Reauthorize each Space at its host to rebuild the projection. If callbacks are enabled, this also registers the new webhook token. Verify delivery: the PDS keeps sending the old token until re-registration, and those requests are refused.

A delete removes the value, not all traces. `isolated_record_versions` keeps the URI, writer DID, prior CID and revision until replacement, writer removal or generation purge. Backups have separate retention.
