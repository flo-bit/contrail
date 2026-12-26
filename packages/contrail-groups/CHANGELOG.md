# @atmo-dev/contrail-groups

## 0.4.0

### Minor Changes

- 2bdf83f: Let an application order the public directory. `index.updatePublicRanks([{ did, rank }])` sets or clears (`rank: null`) a numeric rank per group, up to 500 per call in one database call, and `index.listPublic({ order: 'rank' })` lists the ranked groups first, highest first, then the rest, by name and DID within each, in one query with its own cursor. A rank never lists a group that is not listed anyway. Ranks are kept in a new `groups_directory_rank` table of the private database, created on first use with the directory's; `listPublic()` without `order` is unchanged.

## 0.3.0

### Minor Changes

- 83c5ed2: Expose `ready()`, distinguish application vetoes with `gateRejected`, and recheck a successful snapshot with `index.recheck(snapshot)` on the same runtime. A concealed `SpaceNotFound` during delegation minting now reports `unavailable` with `delegation: 'concealed'` instead of `reauthorize`. Handle this before any generic outage fallback. Revisions now change on replacement grants and readmission. Host pin hooks require validated storage: use Spaces 0.9.1 or later for standalone Spaces initialization, or call Groups `ready()` first.
- 8f242cc: Add a public group directory. `index.refreshPublic()` reads the public profile of groups an application already knows of (name, description, avatar reference, website, join policy) by an anonymous read of each meta Space, at most `limit` per call; a group that is not verifiably public, is at a host the index does not approve, or has a `!hide` or `!takedown` label on its account, profile or config in its meta Space leaves the list. `index.listPublic()` lists and searches them in one query. Use `index.unlistPublic({ group })` when the group's declaration disappears or is moderated. It is off unless `createGroupsIndex({ directory: true })`; a group whose read fails waits before it is asked again. Profiles are kept in a new `groups_directory` table of the private database, created on first use; `directoryMaxAgeMs` (default and maximum one day) is how long a profile may be listed.

### Patch Changes

- ad61617: An anonymous `open()` of a group's meta Space asks the database four fewer queries when the host has to be asked. The sign-off that clears the application's own writes runs only when a write is pending, not after every authorization.

## 0.2.2

### Patch Changes

- 8cb56e5: Open a Space with fewer database round trips. `open()` takes a yes from one snapshot read before asking `getAccess`, and writes what the host's yes leaves as one batch.
- 409f8e5: Run Spaces on PostgreSQL with `BYTEA` checkpoint hashes, a `BIGINT` revocation counter and concurrent schema initialization. Space projection keys now join the URI and generation with `#` instead of a NUL, which PostgreSQL text cannot hold. Groups supports Spaces 0.8 and 0.9, but still requires D1 or SQLite for snapshots.

  Upgrading Spaces to 0.9 requires a new, empty private database even on D1 and SQLite. Writer format v5 rejects v4 before writes because stored rows and encrypted credentials use the old key. Reauthorize each Space to rebuild its projection and re-register any webhooks. Until then the PDS sends the old token and notifications are refused.

## 0.2.1

### Patch Changes

- Clarify that channel renewal needs the visitor's complete group view, even when renewing only a subset of channels.

## 0.2.0

### Minor Changes

- 60728b0: Use a new empty isolated projection (writer format v4) and matching builds. Preserve the previous database and compatible Worker for rollback, including denial, pending-write and recovery evidence. Do not copy access grants or replay writes.

  Spaces drops managed policies and manager endpoints, the invitation entry, subscriptions, durable public follows and snapshots, optional writer completeness mode, and repeated renewal attempts. Configure `notificationEndpoint` instead of service discovery for PDS callbacks. Direct anonymous grants, single-account renewal, verified writer sync and `prepareRecord` remain. Snapshot lists now accept `filterIn` by exact URI or an indexed field.

  Groups stops recording visits and renewing credentials with other people's sessions. Use the active visitor for recovery. Replace `roles()` and `takedowns()` with the authorized view and `takedowns: true` on `read()`. There is no `ownTypes` exemption. Use `changed` with the active writer's delegation when accepted content needs cold read-back.

- 60728b0: Remove the client entry and SDK type re-exports. Install the standalone `@atmo-dev/groups` SDK and Contrail Spaces as peers. Import direct group APIs from the SDK and repo, CID and picture helpers from its `/space` entry.

## 0.1.0

### Minor Changes

- cf25f60: New package: Atmosphere Groups (`org.atgrp`) on Contrail Spaces. A group is read from the local index; its host is asked only to sync and to write.

  `@atmo-dev/contrail-groups/client` is the write side of `@atmo-dev/groups` 0.6.0 (actions, sign-in scopes, Space addresses, record parsers, host lookup) with no index and no database.

  `@atmo-dev/contrail-groups` adds, on top of `@atmo-dev/contrail-spaces`: local views of a group (info, roster, a person's standing and actions, takedowns) by the group host's own rules; read access computed from the synced roster and each Space's policy after one exchange at the host proves a person; a roster freshness window (default 5 minutes); a `renewCredential` helper that picks a sponsor per Space; and warm limits for background sync.

  `groups.read` returns what one release to one person needs (standing, both policies, bounded pages with the group's takedowns applied) in three or four database calls, decided by the same rule as `open` before reading and again before returning. `createGroupsIndex({ ownTypes })` names Space types the application reads as the group behind its own gate; `read` of such a type throws without a `gate`. On the SQLite adapter `read` needs `@atmo-dev/contrail` 0.42.0 and is `unsupported` before it.
