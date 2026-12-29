# @atmo-dev/contrail

## 0.44.0

### Minor Changes

- 8defe8e: Add opt-in `scope: "accounts"` for labelers. With `subjects: "known"`, Contrail checks existing and newly indexed authors by DID alone and accepts live labels even before identity resolution. The default scope still includes record labels. The backfill CLI now checks known accounts during bootstrap, including `--alluvium --profiles` and live-only sources. It exits nonzero on incomplete coverage. Resume with `backfill --only labels` without reimporting records.
- 6d5adc6: Use `contrail backfill --alluvium --profiles` before production cutover. Existing indexes should run `contrail backfill --only profiles` on upgrade because list and record hydration no longer fetches missing profiles. Both live writers now checkpoint relevant identity changes, invalidate migrated PDS locations and queue missing author profiles or handle resolution. Record responses hydrate profiles from the index without refreshing day-old handles. Explicit profile lookup still reads through misses.

### Patch Changes

- 3287178: Use `WITHOUT ROWID` for new SQLite and D1 `graph_edges` tables to reduce writes when storing follows. Existing tables and PostgreSQL are unchanged. No migration or backfill is required.

## 0.43.0

### Minor Changes

- 9fa08b0: **Breaking:** remove precomputed feeds, `getFeed`, fan-out, pruning, reverse follower backfill and automatic follow collection setup. Remove `feeds`, `constellation` and the `getFeed` grant. Existing tables are not dropped. Declare any indexed follow collection explicitly.

  For records by followed authors, enable `graphs`, sync the signed-in DID with `contrail.syncGraph` or protected `POST syncGraph`, then use `networkOf` and optional repeatable `graph` aliases on lists and pipeline queries. Reads only use local snapshots. `graphSource` supports custom SQL. Regenerate Lexicons and client types, grant the new scope and start pagination over. Results reflect indexed history, not the old capped timelines. See `docs/advanced/graphs.md`.

- 6b1a51e: **Breaking:** remove `scheduledIngest` from `createWorker` and the options argument from `contrail.ingest(db?)` and `runIngestCycle(db, config, state?)`. Old arguments are rejected. Reschedule or isolate invocations that depended on a short `maxDrainMs` or a record cap. `ingestEvents` remains a single flat read with its own limits.

  Scheduled ingestion now reads up to 2,000 candidates or 4 MiB at a time and resumes from each saved read while a backlog and time remain. Each batch saves its own checkpoint, handle and account updates atomically. A failed run keeps committed progress. Known actors are rechecked per read. Eligible authors become known with their records, but handle enrichment can wait for a later record or read. PDS exclusion checks still precede admission.

  Account events apply to known actors and actors admitted in the same transaction. An unknown actor's first record in a later batch can be visible despite an earlier takedown, even within one read. Committed holds survive restarts. See `docs/advanced/moderation.md` before upgrading.

  The fixed timing targets for record ingestion are 25 seconds for reads, 40 for starting further batches and 50 for identity work. The first batch can start late. In-flight, maintenance and other scheduled work can run longer. No platform request or CPU limit is guaranteed. See `docs/04-deploy-cloudflare.md` for migration, summary fields and local measurements.

- d8a3b3d: Live ingestion can move to another Jetstream service. List more than one in `jetstreams`: after two minutes of failure, and only if another service has one of our last commits and newer events, ingestion resumes there from that commit with an overlap. A known account takedown stays in force until a provably later activation. A single service, the default, never switches hosts. Only sustained source failures or rejected positions qualify, not quiet connections. A connected frozen service can stall indefinitely. See `docs/advanced/jetstream-failover.md` for limits, assumptions and rollback.

  In a pool, searches continue across runs with bounded probes. Sparse configurations can receive profile traffic for proof even with `profiles: []` when a filter slot is available. These additional profiles are not indexed or resolved, but cost bandwidth and time.

  Changes for a single service:

  - A saved sequence number that the service has never assigned now stops ingestion with an error instead of silently continuing from the newest events. The host then points at another instance. That number is not used again without proof.
  - The cursor HTTP check and WebSocket upgrade each time out after ten seconds. An unanswered handshake can now fail a scheduled run.
  - The same commit observed twice no longer counts as newer because of a later timestamp.
  - Decoder and subscription errors stop a read instead of allowing checkpoints past a damaged frame. Unknown data envelopes also fail closed.
  - Stop all old writers before upgrading. An older writer moving a marked cursor now blocks startup and ingestion. Restore a pre-downgrade backup or rebuild; existing quarantined accounts remain hidden.

  Run normal schema initialization to add nine nullable columns to `cursor` and three columns to `account_state`; positions are kept. Upgrade every writer before adding a second service.

## 0.42.4

### Patch Changes

- a0ff35c: PDS backfill no longer brings back a record that was deleted, or reverts one that was updated, while its `listRecords` response was in flight. A page is now ordered by when it was requested, and it leaves alone any commit received since then.
- 45988a0: Scheduled backfill retries no longer write on idle ticks. A tick with nothing due and no interrupted rebuild is answered by one indexed read instead of acquiring and releasing the run lease (two writes, three reads).

## 0.42.3

### Patch Changes

- 92197d3: Keep failed identity lookups on a one-day retry schedule without renewing old handle or PDS evidence. Profile reads respect stored PDS exclusions, and delayed refreshes no longer overwrite a newer lookup or identity event. Run normal schema initialization before serving requests to add two nullable timestamps to `identities`. Existing rows keep their previous timestamps.

## 0.42.2

### Patch Changes

- f64fa7d: Profile hydration now re-resolves a stored identity that is more than a day old, so a handle change reaches readers even when the account writes nothing that is indexed. Up to 10 stale identities are refreshed per read, in parallel, each with a 2-second timeout that also holds for a `networkOverrides.resolver` that ignores its abort signal; the rest keep their stored handle until a later read. A lookup that times out is saved like a failed one, so it is tried again a day later. After a `did:plc` lookup times out the process answers from stored handles for a minute. `indexedOnly` reads are unchanged.

## 0.42.1

### Patch Changes

- 288c6c7: Fail initialization when schema metadata cannot be read instead of rebuilding full-text search indexes. A fresh database still initializes normally, and the next successful read can reuse an existing schema.

## 0.42.0

### Minor Changes

- cf25f60: `Database` has an optional `readBatch(statements)`: run read statements in one read transaction and return each one's rows, so all of them see one committed state whatever other connections commit meanwhile. The SQLite adapter (`@atmo-dev/contrail/sqlite`) implements it as one synchronous `BEGIN` ... `COMMIT` on its connection, rolled back on error. `batch` is unchanged (a write transaction that returns run results), D1 needs nothing new, and the PostgreSQL and PGlite adapters do not have it. Existing code and custom `Database` implementations need no change.

## 0.41.0

### Minor Changes

- 3799365: Upgrade to the latest `@atcute/*` majors (`lexicons` 3, `client` 6, `identity`/`identity-resolver` 3, `xrpc-server` 3, `atproto` 5, `lexicon-doc` 4), so apps no longer carry `@atcute/lexicons` 2. Types taken or returned from `@atcute/*` (such as `Client` and `DidDocumentResolver`) now come from these versions; `at:space/` URIs are still rejected where a public `at://` URI is expected.

## 0.40.1

### Patch Changes

- cb490c4: Security: a record is only stored under its own URI. `ingestRecords` now drops any event whose `uri` is not `at://<did>/<collection>/<rkey>` in every collection mode (before, only `repos` mode), and PDS backfill and moderator reconcile skip listing entries that name another repo, collection or record key. Before this, a PDS could return another DID's URIs from `listRecords` and overwrite that DID's indexed rows through read-through backfill.

## 0.40.0

### Minor Changes

- e50dfc3: Add `resolveProfiles(db, config, dids, { indexedOnly: true })`: profiles and handles from what is already indexed, with no network request and no write. A DID the index does not know is left out. Use it to name people found in data that must not shape the public index, such as members of a private space; the default read-through fetches and stores a missing profile.

## 0.39.0

### Minor Changes

- 061e384: Alluvium bootstrap downloads exports as zstd (`Accept: application/zstd`; 33 MB for `community.lexicon.calendar.event`, against 49 MB with the old gzip) and decodes them frame by frame with the runtime's built-in zstd: Node 22.15+ and Workers with `nodejs_compat`. Elsewhere it asks for uncompressed lines. Alluvium no longer serves gzip. New `zstd` option on `loadAlluviumExport` to supply a decoder or turn zstd off.

## 0.38.0

### Minor Changes

- 604bac9: Add `actorIndex` to queryable fields: `queryable: { startsAt: { type: "range", actorIndex: true } }` also indexes `(did, field, time_us DESC, uri ASC)` as `idx_<collection>_did_<field>`. A list of one actor's records filtered or sorted by that field (`actor=…&startsAtMin=…&sort=startsAt`) then reads its page from the index instead of reading and sorting every record of the actor. Ascending lists need no sort; descending ones only order records that tie on the field. Measured on SQLite with 71,000 records under one account: 1,000,000 VM steps before, under 1,000 after.

  Setting it on an existing database changes the schema fingerprint, so the next `init` builds the index (about a second per 170,000 records on local SQLite; on a large D1 database, create the index by hand first with the same name and columns, and `init` finds it there). Removing the option leaves the index in place. A queryable field named `did_<field>` cannot be combined with `actorIndex` on `<field>`: `validateConfig` throws.

### Patch Changes

- 88014ac: Read the `_contrail_meta` keys of a warm `init` with one primary-key lookup per key (scalar subqueries of a single row) instead of `key IN (…)`. The table also holds a row per cached profile miss, and with planner statistics from when it was small SQLite answered the IN list by scanning all of it: 600 rows read per `init` on a production D1 database, 5 million a day. No schema change.

## 0.37.0

### Minor Changes

- 7a43e34: Add `excludeRepos` to keep named accounts (`dids`) or every account on a PDS (`pds`, e.g. Bridgy Fed) out of the index. No admission path stores anything for them: Jetstream, persistent consumer, PDS backfill, Alluvium bootstrap, `notify` and actor read-through. That includes records, tombstones, identities and backfill rows. Ingest drops are counted as `excluded_repository`. Each author's PDS is resolved once and saved in a new `repo_hosts` table, created only when `pds` is set (the schema fingerprint is unchanged). Live ingest admits an author whose PDS cannot be resolved; the Alluvium bootstrap waits out resolver failures instead. Changing the list affects new records only.

## 0.36.0

### Minor Changes

- bc77425: Slim moderation, labels, Jetstream live ingest, Lexicon generation, and Alluvium bootstrap:

  - **Moderation & labels:** Remove moderator `override` actions, `moderation_overrides`, `starts_at` delayed-expiry scheduling, `label_backfill_sources`, and `loadReportInboxes` from `@atmo-dev/contrail/moderation` (keeping report & action helpers). Simplify `reconcileModeratorActions` to a stateless bounded PDS diff/sync (up to 1,000 actions / 10 pages per moderator, warning loudly if truncated) and collapse `core/labels/` from 9 files to 3 (`index.ts`, `apply.ts`, `subscribe.ts`). If an existing database previously had active `moderation_overrides` rows, rebuild/backfill it so `moderation_hidden` reflects override removal.
  - **Jetstream live ingest:** Remove the dead v1 `cursor_observations` table and per-commit `DELETE`, drop `getCursorObservations` / `save*CursorObservationStatements` / `cursorBoundaryDuplicatesDropped`, remove persistent-only feed sweep fields (`lastFeedSweepMs`, `lastFullFeedPassMs`, `feedDirty`) from `IngestState`, delete `core/runtime-telemetry.ts`, and share live-ingest session/account helpers between `jetstream.ts` and `persistent.ts`.
  - **Lexicons & CLI (breaking CLI/API removals):** Remove `contrail lexicons all`, `contrail lexicons pull`, `contrail lexicons types`, `pullNsids`, `writeAtcuteConfig`, and the `contrail dev` auto-pull loop. Update scripts that ran `contrail lexicons all` to run `contrail lexicons generate` and `@atcute/lex-cli` (`lex-cli pull` / `lex-cli generate`) directly. `lex.config.js` is now user-managed (`--no-atcute-config` stays accepted as a no-op), `checkLexicons()` diffs in memory, `contrail dev` warns on missing source Lexicons, and `@atcute/lex-cli` + `@atcute/uint8array` are removed from runtime `dependencies`.
  - **Alluvium & schema upgrades:** Remove the legacy pre-v0.32 `bootstrap_state` fallback and redundant legacy fingerprint hashes while preserving cheap upgrades from v0.24–v0.35 databases without rebuilding FTS, running Postgres `ALTER TABLE ... search_vector`, or reseeding `record_versions`. Existing databases refresh `moderation_effective_labels` cleanly; unused legacy tables (`cursor_observations`, `moderation_overrides`, `label_backfill_sources`) remain harmlessly on upgraded databases.

## 0.35.0

### Minor Changes

- dd89ef7: Simplify moderation policy handling by removing the rolling multi-deployment policy-swap state machine and generation write guards:

  - Remove `core/moderation-policy.ts`, `runModerationPolicyJob`, policy-generation nonces/write guards in label ingestion and backfill, `ModerationWriteGuard`, and `ContrailInitOptions` / `deferModerationPolicyJob` (callers passing `{ deferModerationPolicyJob: true }` to `contrail.init(db)` can remove the second argument).
  - Replace with a lightweight `syncModerationSources` check on `initSchema` (still outside `schema_fingerprint` with zero writes on warm init). Changing `moderators` or labeler trust settings on an already-populated database now requires a fresh database and backfill.
  - Skip `runModerationCycle()` / `runPersistentModeration()` when no moderators, `subjects: "known"` labelers, or counted relations are configured.

## 0.34.0

### Minor Changes

- 06acc6e: Move the experimental Spaces `isolated-projection` engine out of core `@atmo-dev/contrail` into the workspace-private `@atmo-dev/contrail-spaces-alpha` package, and replace wildcard `export *` re-exports in `@atmo-dev/contrail`'s root entrypoint with a curated explicit public API.

  - Removes ~170 internal-only root exports (DDL builders, migration keys, route registrars, metadata/feed-prune/moderation internals); the package `exports` map continues to block deep imports.
  - All symbols and referenced types used by the documented public API and downstream apps remain exported from `@atmo-dev/contrail`.

- 743663d: Remove the transactional change-log / outbox delivery subsystem (`config.changes`, `contrail.changes`, `createWorker` `deliveries` / `changeBootstraps` / `delivery` options, `runPersistentDeliveries`, and `contrail changes` CLI commands).

  - Passing a leftover `changes` key in `ContrailConfig` now throws in `validateConfig()`.
  - Existing databases that never configured `changes.consumers` keep an unchanged `schema_fingerprint` and continue working without migration.
  - Existing databases that previously enabled `changes.consumers` will run a one-time schema check on first `init` and leave the unused `change_*` tables behind (you can drop them manually once upgraded).

- ef7a949: Remove the `contrail init --prefix` Lexicon registry wizard and the `contrail connect` consumer lockfile/scaffolding CLI command.

  - `contrail init [dir]` remains as a lightweight offline starter-config generator (`contrail.config.ts`).
  - Projects that previously ran `contrail connect` can run `contrail lexicons all --config <path>` when `contrail.config.ts` is available locally, or fetch `/.well-known/contrail` and its `lexicons.url` bundle and run `@atcute/lex-cli generate` with `@atmo-dev/contrail/client` (`createPublicServiceClient`; see `docs/02-client.md`).

## 0.33.0

### Minor Changes

- 1beee69: - Decouple per-collection FTS rebuilds (`fts_fingerprints`) and one-time v17 legacy migrations (`legacy_migrations_version`) from the global `schema_fingerprint` in `initSchema` (including stamping markers once on existing databases at the current fingerprint), so unrelated config changes (such as removing `feeds`) do not rebuild unchanged FTS tables or rescan `record_versions` on cold start, while editing `searchable` fields on SQLite/D1 rebuilds only the changed collection.
  - Make Alluvium export backfills safe and fast on remote Cloudflare D1: stop swallowing real FTS rebuild errors in `rebuildDerivedProjections` and `applyFtsTables` (ignoring only missing-FTS5-module errors), add bounded resumable keyset-chunked FTS and relation-count rebuilds (`rebuildChunkSize`, `onProgress`, durable `"rebuilding"` phase — an interrupted bootstrap in `"rebuilding"` requires this release or newer to resume) defaulted in `bootstrapAlluvium` for Wrangler/D1 (`batchSize: 250`, `rebuildChunkSize: 500`) without slowing down direct SQLite/PostgreSQL callers, pack fresh Alluvium bulk loads into single-round-trip `json_each(?)` batches without redundant pre-insert `SELECT`s / projection guards / unused feed fan-out, and print periodic progress in the CLI.
  - Fix `contrail backfill --remote` and `contrail changes --remote` for Wrangler v4 (`>= 4.37.0`): resolve the target D1 binding's `database_id` from `wrangler.jsonc`/`wrangler.toml` (with optional `--env` and `--wrangler-config`, no hardcoded `"production"` env and no permanent `"remote": true` required), connect via an ephemeral remote proxy config, and fail closed instead of falling back to local `.wrangler/state`.

## 0.32.1

### Patch Changes

- 16fba29: Fix PostgreSQL 17 runtime issues found by live PostgreSQL tests: handle `42710` (`duplicate_object`) and route FTS/count index DDL through `runIdempotentDdl` during concurrent `initSchema`, and avoid an untyped `(? IS NULL OR position <= ?)` parameter in `claimChangeRange`.

## 0.32.0

### Minor Changes

- 7400419: Remove unused Phase-3 fresh-generation scaffolding (`generations`, `pds-snapshot`, `jetstream-source`, `jetstreamUrlOption`) and drop the unused `@atproto/lex` and `@atcute/jetstream` runtime dependencies.

  Collapse the generic multi-provider bootstrap layer (`sources`, `bootstrap`, `verification`, `AlluviumChangeSource`, and global `bootstrap_state` / `bootstrap_snapshot_progress` tables) into a direct resumable Alluvium export loader (`loadAlluviumExport`, `getAlluviumBootstrapState`) in `@atmo-dev/contrail/alluvium`. The separate post-load `verifyBootstrapCandidate` / `getBootstrapVerification` integrity gate was removed alongside `verification`.

  `contrail backfill --alluvium`, `contrail dev --alluvium`, `bootstrapAlluvium`, and `bootstrapAlluviumDatabase` now store resume state in `_contrail_meta`. Existing databases retain any legacy `bootstrap_state` / `bootstrap_snapshot_progress` tables harmlessly, and databases whose Alluvium bootstrap completed on an earlier version are still recognized as complete on restart (any interrupted pre-0.32 bootstrap must be discarded and started fresh).

### Patch Changes

- e3d24ff: Cache the Hono router and validation context across per-request Worker bindings, deduplicate concurrent cold-start initialization, and fix several core correctness and performance bugs across routing, hydration, feeds, notifications, persistent ingestion, and database adapters.

  Note for PostgreSQL / PGlite callers: `INT8` / `BIGINT` columns (including aggregate results such as `COUNT(*)`) are now coerced to `number` based on PostgreSQL OID 20 rather than only a hardcoded column-name list.

## 0.31.0

### Minor Changes

- a7a64d9: Add `recordFilterTombstones` to collection config. With `false`, a record rejected by `recordFilter` that has no stored version is dropped without writing a tombstone, so a filter that rejects most of a high-volume collection no longer costs a row per rejected record. A rejected update to an indexed record is still removed. The default is unchanged.

## 0.30.1

### Patch Changes

- 24968a0: Scheduled ingestion no longer scans the whole index for known accounts on every run. It now looks up only the accounts that write to known-accounts-only collections (profiles, follows) in the events it is reading, up to 500 per query, so the rows it reads follow the number of accounts seen on the network, not index size. On Cloudflare Workers, where nearly every scheduled run starts in a new isolate, the old scan read every record table once a minute.

  A new `maxActorLookups` ingest option (default 20) caps those queries per run. A run that reaches it stops with `stop_reason: "actor-lookups"` and the next run continues from there.

  Scheduled backfill retries (`retryBackfill`) no longer read the whole `backfills` table on every run: a new index covers only unfinished work, and the account list is loaded only when something is due. The index is added on the next `init` without rebuilding anything.

## 0.30.0

### Minor Changes

- ca57f52: Replace the Alluvium bootstrap adapter with one for the new export service.

  `contrail backfill --alluvium` and `contrail dev --alluvium` now load a fresh generation from a single streamed export per bootstrap (default `https://backfill.atmo.tools`) and resume live ingestion from a timestamp cursor just before the export's snapshot, on whichever Jetstream service is configured. The service rebuilds its snapshot about hourly; an export from a snapshot more than six hours old is refused (`maxAgeUs`), as is one older than the snapshot the bootstrap began with. An interrupted bootstrap resumes where it stopped for up to 24 hours (`replayWindowUs`); after that live ingestion could no longer replay from its cursor, and it asks for a fresh database. Running either command again on a loaded database is a no-op, and `--only records` is accepted alongside `--alluvium`.

  The SQLite paths (`--sqlite`, `contrail dev`) also drop the record tables' secondary indexes while loading and build them once at the end; A snapshot record can carry its own `timeUs`, which the Alluvium adapter sets, so each loaded record keeps the time it was written instead of the oldest time in its batch. `DatabaseBootstrapTarget` exposes the deferred indexes as `deferSecondaryIndexes` and the bootstrap helpers as `deferIndexes`. It is off for D1, where one statement cannot index a large table within its time limit.

  Breaking, for the experimental `@atmo-dev/contrail/alluvium` entry point and CLI flags:

  - The version-1 manifest protocol (bases, archive tails, checksummed objects) is no longer supported. `AlluviumCollectionManifest` and the related types are gone.
  - `createAlluviumBootstrapSources` takes `{ endpoint?, source: { id, epoch }, token?, rewindUs?, maxAgeUs? }`. The `jetstream` option and `source.url` are removed.
  - `bootstrapAlluvium` / `bootstrapAlluviumDatabase` no longer take `sourceUrl`, `retentionUs`, `watermarkCollections` or `allowPartial`; `sourceId` and `sourceEpoch` default to `config.orderedSource`. The result's `archiveBoundary` is now `handoff`, and it gains `alreadyComplete`.
  - CLI: `--alluvium-source-id`, `--alluvium-source-url`, `--alluvium-epoch`, `--alluvium-retention-hours` and `--allow-partial` are removed; `--alluvium-token` is added (also read from `ALLUVIUM_TOKEN`).
  - A local database bootstrapped by the previous adapter cannot be continued: `contrail dev --alluvium` no longer derives `orderedSource` from the Alluvium flags, so delete the old dev database (`.contrail/dev.sqlite`) and load it again.

## 0.29.1

### Patch Changes

- 5d2c690: Reduce indexed profile hydration from eight sequential database reads to one joined read per 50 DIDs and profile collection. Include handles, current moderation visibility and cached profile misses in the same read. Preserve per-collection read-through for genuine misses and re-read indexed state after enrichment so concurrent hides, deletions and newer profile versions are respected.

## 0.29.0

### Minor Changes

- 56d0a2e: Add opt-in isolated projection, exact service-auth and record-validation extension seams for PDS-hosted Spaces. Keep the public projection, validator, moderation authentication and routes unchanged by default.

  Add the workspace-private Spaces extension targeting the October 29 alpha: single explicit policies, space/memberspace/managedspace endpoints, authenticated published-policy discovery, body-based credential exchange, tagged HTTP signatures, MAC/KEM verification and STAR recovery. Re-register notifications when the authority PDS changes. Add PDS-owned reusable invitation operations with personalspace control storage with app-owned offline host authorization; application UI and real-PDS rollout remain separate release gates.

## 0.28.0

### Minor Changes

- 464f633: Add per-collection `repos` allowlists for indexing records from explicit publishing DIDs. Seed exact repository/collection backfill pairs without relay discovery, enforce publisher scope across live ingestion, backfill, snapshots and notify, and block out-of-scope record read-through. Persist registered scopes and require a projection rebuild before changing them. Existing collection defaults remain unchanged.

## 0.27.1

### Patch Changes

- 1067918: Fix `contrail append-scheduled` forwarding through SvelteKit's production CSRF guard by sending `Content-Type: application/json` alongside the configured cron secret. Reject non-success HTTP responses in the `ctx.waitUntil()` promise so authentication and server failures are reported as scheduled failures rather than silent successes. Fetch exceptions continue to propagate.

  Consumers must rerun their framework build before `append-scheduled`: previously patched bundles retain the idempotence marker and are not updated in place.

## 0.27.0

### Minor Changes

- b7e0040: Expose server-only `createModerationReports` operations for embedded applications using their existing authenticated sessions. Share report validation, transaction-safe quotas, moderator authorization, private previews and resolution with the JWT-protected XRPC routes. Keep XRPC authentication unchanged; `moderation.reports: false` disables route exposure without disabling explicit server operations.

  Persist bounded PDS profile misses (one day for authoritative absence, one hour for transient failures) so embedded apps do not repeatedly fetch absent profiles. Indexed/live profiles still take precedence. Update the CID dependency for compatibility with current Atcute CBOR releases.

## 0.26.0

### Minor Changes

- Add the `@atmo-dev/contrail/pglite` adapter for caller-owned PGlite instances, including in-memory and persistent embedded PostgreSQL. Share SQL and row normalization with the Postgres adapter, report affected write counts correctly, and exercise the public adapter in PostgreSQL dialect tests.

## 0.25.0

### Minor Changes

- 2871a34: Prune only the feeds an ingest batch grew. Before, ingesting any feed-mutating record set off a prune of the next 500 actors' feeds, whether or not those feeds had changed. Now ingest looks up the followers of the batch's authors, adds the batch's new or repointed followers, and prunes just those feeds. Constellation follower backfill prunes the feeds it fills. The rolling sweep still runs as the recovery pass, and when a batch grows more feeds than one slice's budget.

  New exports: `pruneGrownFeeds` (with its `GrownFeedPruneResult` type) and `runGrownFeedPrune`.

  **breaking.** `runGatedFeedPrune` now takes the applied events instead of a `feedTouched` boolean. If you call it yourself, pass the events instead of the flag:

  ```ts
  // before
  await runGatedFeedPrune(
    db,
    config,
    applied.some((e) => feedMutatingNsids.has(e.collection))
  );
  // after
  await runGatedFeedPrune(db, config, applied);
  ```

## 0.24.0

### Minor Changes

- b9502a2: Expose canonical author declarations as a separate optional `selfLabels` field on record, profile, feed, relation/reference and private moderator preview views. Normalize current record metadata without database writes or extra queries; self-labels never enforce visibility or depend on accepted labelers. Export `extractSelfLabels` and `SelfLabel`, update generated view contracts, and bundle the standard label definitions as an offline fallback for complete service/type-generation bundles.
- bcd84f8: Add moderation: public moderator action records (`tools.atmo.moderation.action`) with overrides, per-source label trust (`enforce`, `values`, `subjects: "known"` with bounded first-seen `queryLabels` backfill), enforced SQL visibility, private method-bound report endpoints, and Jetstream v2 account lifecycle state.

  - Enforcement uses an indexed, materialized `moderation_hidden` table, updated in the same transaction as each label, action, override or account change. Built-in queries, hydration, feeds, search, profiles and stored relation counts exclude hidden actors and records. Custom SQL can use the exported `visibleRecordSql(alias)`.
  - Account lifecycle applies to every instance, with or without moderation config: deactivated, deleted, taken-down and suspended actors this instance holds data for are hidden, and reactivation restores their retained data. Scheduled drains gain a separate `maxAccountUpdates` budget (default 500).
  - Moderator and label-source policy is tracked outside the schema fingerprint and applied by a bounded, resumable job, so policy edits never rebuild search indexes. `init()` accepts `deferModerationPolicyJob` to leave that job to moderation cycles; `createWorker` uses it for requests.
  - Reports can live in stable instance-owned storage (`reportsDb`, `createWorker({ reportsBinding })`). Client helpers for reports, moderator inboxes and action records are available from `@atmo-dev/contrail/moderation`. Account-report previews include CID-filtered labels on displayed profile records, and bounded request bodies accommodate valid reasons including JSON escaping.
  - Moderator reconciliation bounds local lookups and shares its mutation budget between updates and missed deletions. Large local deletion backlogs drain over repeated complete fresh listings.
  - Label `cts` values more than five minutes in the future are rejected, and label creation timestamps keep millisecond precision.
  - Known-subject label backfill restarts pagination after an explicit `InvalidCursor` error; transient failures keep the saved cursor.

  Schema version 17 adds the moderation, lifecycle and report tables and converts stored label creation timestamps from seconds to milliseconds exactly once. Stop older Contrail processes before upgrading, and run `contrail lexicons generate` after enabling moderation.

### Patch Changes

- 96f336e: Fix `contrail append-scheduled` for adapter-cloudflare 8 / SvelteKit 3 Worker output. The command now accesses the Worker's public default export through a live ESM self-import instead of assuming a generated variable named `worker_default`. Older bundled default exports remain supported, and no extra files are added to the public assets directory.

  Preserve authenticated cron forwarding and existing Worker handlers. Safely quote custom cron paths and secret environment-variable names in the generated JavaScript.

- 4197137: Reduce unrelated-data reads during record deletion and equality-filtered listing. Feed items now have a URI index, and equality-queryable fields use `(field, time_us DESC, uri ASC)` indexes instead of redundant single-field indexes. Range indexes are unchanged. Chronological cursors expose their time bound so filtered deep pages can seek past newer matches while preserving URI tie-breaking and moderation visibility.

  For an unchanged configuration, the preceding schema upgrades indexes in place without rebuilding FTS, recounting records, or resetting records and source progress. Replacement indexes are created before old indexes are removed, and interrupted upgrades can retry. Index construction incurs one-time database work; the feed URI index adds ongoing index writes per feed entry.

- dc087b1: Pump external labelers concurrently during scheduled ingestion so a long-lived first stream cannot starve later sources. Include endpoint resolution in each cycle's time budget. Honor explicit labeler endpoint overrides when resuming cursor-only checkpoints or replacing a cached endpoint.

  With `backfill: false`, a quiet labeler whose first "from now" connection saw no frame no longer skips labels issued between scheduled cycles: the next cycle replays from the beginning, keeping only labels created after that first connection (allowing five minutes of clock skew). The cutoff persists across partial replay cycles and reconnects, even after a nonzero cursor is saved.

## 0.23.0

### Minor Changes

- e050b0b: Add verified Lexicon-prefix initialization with CID-pinned dependency bundles, automatic safe query fields, and optional reference/relation prompts.

## 0.22.1

### Patch Changes

- 825aa85: Keep optional CPU telemetry and Jetstream v2 cursor preflights compatible with Cloudflare Workers. Exposed but unimplemented `process.cpuUsage` methods now degrade to `null`, and cursor probes use a receiver-safe fetch call with fail-closed manual redirect handling.

## 0.22.0

### Minor Changes

- b851583: Switch scheduled and persistent live ingestion to Jetstream v2 using the official `@bsky/jetstream` client. Live cursors now use instance-local sequence numbers, one normalized v2 service is durably pinned to each generation, legacy timestamp cursors transition atomically into the seq domain, and existing PDS/Alluvium historical acquisition remains unchanged. Alluvium bootstrap now has a separate `sourceUrl`/`--alluvium-source-url` for its legacy v1 manifest identity. Unscoped `getCursor` responses now return `{ cursor }`; ordered-source responses retain their opaque `{ source, epoch, cursor }` position. The minimum supported Node.js version is now 22.15.

### Patch Changes

- 28f94c9: Allow config-backed `contrail dev` and `contrail connect` to continue after confirmation when configured Lexicons cannot yet be resolved, omitting incomplete schema closures and generating untyped values for affected records.

## 0.21.2

### Patch Changes

- 60e7b3a: Run Atcute's Lexicon CLI with an explicit module redirect for its byte-array helper so `contrail dev` works with pnpm's strictly isolated global package links.

## 0.21.1

### Patch Changes

- de3f48a: Declare the byte-array helper used by Atcute's Lexicon CLI so `contrail dev` can resolve Lexicons in isolated `pnpx` installs.

## 0.21.0

### Minor Changes

- 2202c5e: Add `contrail init [directory]` to create a ready-to-run starter `contrail.config.ts` without overwriting an existing config.

## 0.20.1

### Patch Changes

- 92fedb0: Bound scheduled Jetstream cycles by retained candidate count, distinct identity updates, and serialized bytes; batch identity writes; drop exact transport observations before admission; preserve same-timestamp observations and durable actor scope across capped restarts; capture empty initial cursors safely; reject rollback-prone endpoint pools in scheduled mode; and emit one bounded aggregate cycle summary.

## 0.20.0

### Minor Changes

- bc2f4c1: Add the first transactional projection change-log milestone. Optional static consumer definitions now create a fresh-generation log, durable registrations, and collection/phase coverage ledger. Winning logical URI changes append compact references atomically with canonical records, derived projections, tombstones, and source checkpoints; disabled configurations create no log tables or append writes.

  Harden all projection writers with transaction-time predecessor guards and bounded conflict retries so overlapping cron, persistent, notify, and backfill work cannot commit stale canonical or derived state. Add independent bounded consumer leases, filtered/coalesced claims, set-oriented current-state hydration, CAS acknowledgement, failure backoff, lease renewal, private status, and manual retry APIs. Add crash-safe current-state snapshot/tail/activation bootstrap, safe additive consumers over existing coverage, required-consumer readiness gates, consumer-aware bounded pruning, and audited explicit skip operations. Current-state consumers require both projection phases, and candidate destination tokens are scoped strictly to bootstrap deliveries. Private `contrail changes` commands cover status, retry, prune, and skip. Add fair bounded Worker delivery after ingestion/retries, best-effort immediate notify wakes, runtime handler validation, deadline cancellation, isolated retry scheduling, and a persistent delivery supervisor. Include an app-owned atmo.rsvp Meilisearch reference consumer with task-success acknowledgement, hidden/delete convergence, candidate-index snapshot/tail bootstrap, and idempotent generation-marker activation. Enabling or expanding log coverage on a populated generation fails closed pending explicit quiet-boundary migration tooling.

## 0.19.0

### Minor Changes

- 2e01ffe: Correct service auth to use an exact fragmented DID service audience and deterministic least-privilege OAuth RPC scope. Discovery, provider locks, generated clients, and DID documents now distinguish the base service DID from the JWT audience and pin the protected method set. Existing consumers must reconnect, regenerate, and reauthorize; old plain-DID/wildcard OAuth grants are not compatible.

## 0.18.0

### Minor Changes

- 4b420c6: Remove whole-service contract digests with clean version-2 service manifests and provider locks. Anonymous generated clients now call providers without a discovery preflight, while content-addressed Lexicon verification and service-auth discovery remain. `contrail connect` now accepts owned config files or directories to generate a local typed API without changing the deployment lock, generated clients expose local/target factories, and `contrail dev` no longer writes consumer connection artifacts.

## 0.17.1

### Patch Changes

- 0039ab2: Replace SQLite and D1 full-text-search URI scans with an ordinary unique URI-to-rowid mapping and direct FTS5 rowid mutations. Existing URI-bearing FTS tables are rebuilt transactionally from canonical records, stale-fingerprint projections are rebuilt and verified before acceptance, duplicate search rows are removed, and incremental/rebuild whitespace normalization now agrees. PostgreSQL search remains unchanged.

## 0.17.0

### Minor Changes

- a5ebbba: Add an optional experimental Alluvium fresh-generation adapter plus D1 and SQLite `contrail backfill --alluvium` workflows. Add a zero-configuration SQLite `contrail dev` service with automatic Lexicon resolution, backfill, bounded live ingestion, localhost public-service discovery, stable local consumer lock/type/client generation, and loopback-only open notify without fictitious service auth. Add per-collection `validate: true`, bound to the exact generated runtime bundle with shared CID/strictness knobs; omitted or false collections remain unvalidated. Auto-added profile/follow collections no longer create generic public methods. The Alluvium adapter pins compatible version-1 collection manifests, verifies immutable gzip objects before projection, resumes multipart bases, replays archived puts/deletes, and atomically seeds the normal live cursor at the archive boundary under an operator-owned continuity epoch.

## 0.16.0

### Minor Changes

- 9baa877: Add discoverable AT Protocol service authentication, unified authenticated clients for PDS and provider methods, and automatic authoritative update notifications after tracked record writes.
- 6d6c750: Restore deterministic query-Lexicon generation from Contrail config, add drift checking, and orchestrate source pulling and TypeScript generation through Atcute.
- aad30e2: Add self-describing anonymous read-through services with verified contracts, durable ordered-source positions, cacheable Lexicon discovery, and a safe `contrail connect` workflow for typed independent clients.

## 0.15.0

### Minor Changes

- e5a3e49: Add source-neutral snapshot and ordered-change contracts, capture-first bootstrap orchestration, and a database-backed target that commits projection progress atomically for fresh generations. Persist source continuity epochs and the capture mark before snapshot preparation. Add resumable, host-aware relay/PDS snapshots plus source-confirmed Jetstream marks, bounded ordered replay, retention-expiry detection, required source-semantics gates, durable bounded failure categories, aggregate candidate verification, and an immutable deployment-tuple registry with compare-and-swap activation and rollback retention.

## 0.14.1

### Patch Changes

- 2826860: Remove the best-effort post-commit sink API. Contrail now limits core ingestion to transactional SQL projection instead of invoking external callbacks after live or historical commits.

## 0.14.0

### Minor Changes

- 0b36208: Add opt-in strict runtime Lexicon validation and canonical DAG-CBOR CID verification to the shared ingestion path. Route profile enrichment and Constellation follows through the same admission, source-ordering, projection, and sink behavior; expose bounded aggregate rejection diagnostics; and keep bulk backfill efficient by prefiltering out-of-scope dependencies, treating successful PDS pages as authoritative observations, and flushing diagnostics once per run.

## 0.13.1

### Patch Changes

- b4a0125: Add durable source ordering metadata and tombstones so stale creates, updates, and deletes cannot replace newer state. Commit live Jetstream cursors atomically with projection, checkpoint only yielded events, preserve failed persistent batches, separate record time from source time, migrate existing rows to version metadata, and update supported dependencies.

## 0.13.0

### Minor Changes

- 8c5cea6: Collapse Contrail into one public package and one AppView implementation. Remove the spaces, authority, record-host, community, realtime, sync, and custom Lexicon-tooling products. Route Jetstream, persistent, backfill, and immediate synchronization records through the shared `ingestRecords` admission and projection path. Make materialized relation counts converge when children arrive before parents, and prevent transient PDS failures from being interpreted as authoritative deletions. Keep dependent-subject filtering scoped to dependent collections and restore typed example XRPC clients with Atcute's generator. Preserve `node:sqlite` in the published adapter, make all query and search cursors stable across tied and typed/null rows, use Worker-safe cursor encoding, and bound the complete notify resolution/fetch/body operation. Admit newly discovered actors and their dependent mutations as one batch, and keep subject decisions mutation-local so deletes always pass. Existing pagination cursors from 0.12 are intentionally invalidated by the new stable cursor format; clients should discard persisted cursor tokens when upgrading. Local development now launches Wrangler through the workspace's pnpm installation instead of invoking `npx`.
- a8a2b45: Remove the incomplete `refresh` PDS sweep from the public API, CLI, Wrangler helpers, examples, and documentation. Normal ingestion resumes from its saved source cursor; deployments whose source history has expired should rebuild into a fresh database rather than rely on partial reconciliation that cannot safely infer deletions.

### Patch Changes

- ad9557c: Keep failed PDS and relay work pending with bounded retries instead of marking account rows complete. Retry due PDS accounts automatically in small scheduled slices with persisted exponential backoff up to 48 hours, a ten-scheduled-attempt limit, and an overlap lease. Add durable backfill and discovery state to the JSON overview and `/status` endpoint, including running/complete state, retry timing, per-collection progress, and mutually exclusive complete/pending/retrying/failed account counts.
- c74aec5: Group historical fetches by PDS with bounded per-host concurrency, stream resolved identities directly into host workers, cancel timed-out requests, defer failed initial accounts to scheduled retries, atomically commit canonical pages with cursor checkpoints, and rebuild FTS and relation counts with set-based SQL after canonical bulk loading. SQLite batches now use synchronous transactions so concurrent backfill work cannot overlap or partially commit.

## 0.12.2

### Patch Changes

- Updated dependencies [32ace91]
  - @atmo-dev/contrail-appview@0.12.2
  - @atmo-dev/contrail-base@0.12.2
  - @atmo-dev/contrail-authority@0.12.2
  - @atmo-dev/contrail-record-host@0.12.2

## 0.12.1

### Patch Changes

- Updated dependencies [833a659]
- Updated dependencies [74a2d3d]
- Updated dependencies [9e01ada]
- Updated dependencies [9894787]
  - @atmo-dev/contrail-appview@0.12.1
  - @atmo-dev/contrail-base@0.12.1
  - @atmo-dev/contrail-record-host@0.12.1
  - @atmo-dev/contrail-authority@0.12.1

## 0.12.0

### Patch Changes

- Updated dependencies [91278c6]
- Updated dependencies [6b34d87]
  - @atmo-dev/contrail-appview@0.12.0
  - @atmo-dev/contrail-base@0.12.0
  - @atmo-dev/contrail-authority@0.12.0
  - @atmo-dev/contrail-record-host@0.12.0

## 0.11.0

### Patch Changes

- Updated dependencies [1aeee9a]
  - @atmo-dev/contrail-appview@0.11.0
  - @atmo-dev/contrail-base@0.11.0
  - @atmo-dev/contrail-authority@0.11.0
  - @atmo-dev/contrail-record-host@0.11.0

## 0.10.0

### Patch Changes

- Updated dependencies [89aee1b]
  - @atmo-dev/contrail-appview@0.10.0
  - @atmo-dev/contrail-base@0.10.0
  - @atmo-dev/contrail-authority@0.10.0
  - @atmo-dev/contrail-record-host@0.10.0

## 0.9.1

### Patch Changes

- Updated dependencies [4c8fedb]
  - @atmo-dev/contrail-base@0.9.1
  - @atmo-dev/contrail-appview@0.9.1
  - @atmo-dev/contrail-authority@0.9.1
  - @atmo-dev/contrail-record-host@0.9.1

## 0.9.0

### Patch Changes

- Updated dependencies [8f0b87e]
  - @atmo-dev/contrail-appview@0.9.0
  - @atmo-dev/contrail-base@0.9.0
  - @atmo-dev/contrail-authority@0.9.0
  - @atmo-dev/contrail-record-host@0.9.0

## 0.8.0

### Minor Changes

- bea0dd2: A third community-creation mode: **provision**. alongside the existing `adopt` (caller already has a `did:plc`) and `mint` (caller wants a DID but brings their own PDS) modes, contrail can now provision a community on a stock `@atproto/pds` end-to-end — minting the `did:plc`, creating and activating the PDS account, generating an app password, and persisting credentials so the existing `community.putRecord` / `.deleteRecord` publish path keeps working. contrail never holds PDS admin credentials.

  **`xrpc/{ns}.community.provision`** runs the five-step PLC + PDS dance (key generation → PLC genesis → `createAccount` → `getRecommendedDidCredentials` + signed PLC update op → `activateAccount`), persists each step in a new `provision_attempts` table so a partially-failed attempt can be resumed, mints an app password, and seeds the session cache.

  **`contrail-community reap [--all-stuck] [--older-than <minutes>] [--db <url>] [--dry-run]`** new CLI (a bin shipped by `@atmo-dev/contrail-community`) that cleans up provision attempts which didn't reach `status='activated'` by tombstoning their PLC entries. `--dry-run` is the default; per-row confirmation is required for live reaping unless `--all-stuck` is given. `--all-stuck` only acts on rows idle at least `--older-than` minutes (default 30) so a bulk run can't tombstone an in-flight provision. Runs against the Cloudflare D1 binding by default, or against the decoupled Postgres index when `--db`/`DATABASE_URL` is set. It ships as a contrail-community bin because the PR #30 package split removed contrail's edge into community code: under pnpm's isolated `node_modules` the core `contrail` CLI can't resolve `@atmo-dev/contrail-community`, so `contrail reap` only registers in hoisted installs where both packages sit together.

  custody model: the caller supplies a `rotationKey` and that key sits at `rotationKeys[0]` — the highest-priority rotation slot on the resulting DID. contrail generates a subordinate keypair and persists it (AES-GCM-encrypted under `masterKey`) at `rotationKeys[1]`, so it can submit later PLC ops on the community's behalf — most importantly the post-activation PLC update during provision, and the tombstone op that `reap` issues to clean up stuck DIDs.

  the caller's key dominates: PLC's 72-hour nullification window means any op contrail signs with its subordinate key can be overridden within 72h by an op signed with the caller's key. with this caveat: a tombstone is irrevocable. a malicious or compromised contrail instance could tombstone any DID it provisioned. there is no managed code path, no shared rotation, and `rootCredentials` are returned to the caller in the response so they can also be persisted out-of-band.

  what you need to configure / know:

  - new `community` config block: `masterKey` (32-byte AES-GCM envelope key for the encrypted credential columns), `allowedProvisionPdsEndpoints` (URL-origin matching, collapses scheme case / default ports / trailing slash / IDN), optional `plcDirectory` override.

  - **provisioning fails closed.** When `allowProvisioning` is true, `allowedProvisionPdsEndpoints` MUST be non-empty — a missing/empty allowlist no longer means "accept any PDS" (that was a fail-open hole: any caller could have a PLC genesis op signed by Contrail's rotation key against an attacker-chosen PDS). To deliberately accept any endpoint, set the separate, loud `allowAnyProvisionPdsEndpoint: true`. The field was renamed from `allowedPdsEndpoints` to make clear it gates _provisioning_ only, not which PDSes Contrail reads/indexes.

  - new tables `provision_attempts` and `community_credentials`. credentials are stored AES-GCM-encrypted under that key; lose the key, lose the ability to mint sessions for previously-provisioned communities.

### Patch Changes

- Updated dependencies [d7e0936]
  - @atmo-dev/contrail-base@0.8.0
  - @atmo-dev/contrail-appview@0.8.0
  - @atmo-dev/contrail-authority@0.8.0
  - @atmo-dev/contrail-record-host@0.8.0

## 0.7.0

### Minor Changes

- 7e3145b: Spaces refactor: split authority + record host into independently runnable
  roles, add space credentials, extract community into its own package.

  **Breaking — config shape**

  `spaces` is no longer flat — split into `authority` and `recordHost`:

  ```ts
  // before
  spaces: {
    type: "com.example.event.space",
    serviceDid: "did:web:example.com",
    blobs: { adapter, maxSize },
  }

  // after
  spaces: {
    authority: {
      type: "com.example.event.space",
      serviceDid: "did:web:example.com",
      signing: await generateAuthoritySigningKey(),
    },
    recordHost: {
      blobs: { adapter, maxSize },
    },
  }
  ```

  **Breaking — community moved to its own package**

  Community has been extracted to `@atmo-dev/contrail-community`. Wire it via
  `createCommunityIntegration`:

  ```ts
  import { Contrail, resolveConfig } from "@atmo-dev/contrail";
  import { createCommunityIntegration } from "@atmo-dev/contrail-community";

  const resolved = resolveConfig(config);
  const communityIntegration = createCommunityIntegration({
    db,
    config: resolved,
  });
  const contrail = new Contrail({ ...config, communityIntegration });
  ```

  The community config (`config.community`) stays the same; only the wiring
  moves. Imports of `CommunityAdapter`, `registerCommunityRoutes`,
  `reconcile`, etc. now come from `@atmo-dev/contrail-community` instead of
  `@atmo-dev/contrail`.

  **New — space credentials (`X-Space-Credential`)**

  The space authority issues short-lived ES256 JWTs (default 2h TTL) via
  `<ns>.space.getCredential` and `refreshCredential`. The record host accepts
  them on read/write paths in lieu of per-request service-auth JWTs. Skips
  DID-doc fetches and member checks; the credential's signature is the proof.

  Generate a signing key once at deploy time:

  ```ts
  import { generateAuthoritySigningKey } from "@atmo-dev/contrail";
  const signing = await generateAuthoritySigningKey();
  // Store the JWK; pass to spaces.authority.signing.
  ```

  **New — binding resolution**

  Verifiers can resolve "which authority signs for this space?" from three
  sources, in order: local enrollment table, PDS records at
  `at://<owner>/<type>/<key>`, DID-doc `#atproto_space_authority` service
  entry, owner-self fallback. Lets user-owned DIDs authorize a third-party
  authority via a normal PDS write — no DID-doc surgery.

  **New — independent deployments + enrollment**

  The authority and record host can run as separate processes/operators.
  A new `<ns>.recordHost.enroll` endpoint lets owners (or authorities)
  register a space onto a host. In-process deployments auto-enroll on
  `createSpace`; nothing changes for single-instance setups.

  See `docs/10-deployment-shapes.md` for all-in-one / authority-only /
  host-only configurations and when to choose each.

  **Migration**

  For most deployments running spaces today, the migration is:

  1. Update the config: split `spaces.{type, serviceDid, blobs}` into
     `spaces.authority.{type, serviceDid}` and `spaces.recordHost.{blobs}`.
  2. Generate and store an authority signing key
     (`generateAuthoritySigningKey()`); add to `spaces.authority.signing`.
  3. If using community: install `@atmo-dev/contrail-community`, build
     `createCommunityIntegration({ db, config })`, pass via
     `new Contrail({ communityIntegration })` (or `createApp({ community })`).

  Existing service-auth JWT clients keep working as a fallback path.
  Migrate to space credentials when convenient — exchange a JWT for a
  credential once via `getCredential`, then reuse it.

### Patch Changes

- @atmo-dev/contrail-base@0.7.0
- @atmo-dev/contrail-authority@0.7.0
- @atmo-dev/contrail-record-host@0.7.0
- @atmo-dev/contrail-appview@0.7.0

## 0.6.0

### Minor Changes

- af24714: Add per-collection `recordFilter` and apply Jetstream `#identity` handle changes during ingest.
  - `CollectionConfig.recordFilter?: (record) => boolean` runs against each create/update during ingest; returning false drops the record before it reaches the DB. Useful for narrowing high-volume collections to just the records you care about (e.g. only `app.bsky.feed.post` records mentioning a particular URL). Deletes are not filtered, so they still tear down any record the filter previously let through. Throws are caught, logged, and treated as drops.
  - Jetstream `#identity` events (handle changes) now flow through to the `identities` table via a new `applyIdentityEvent` helper. UPDATE-only — unknown DIDs are no-ops so we don't materialize partial rows lacking PDS.

## 0.5.0

### Minor Changes

- 1a6d8cf: Follow-feed overhaul. Several related changes that together fix correctness and storage problems with how follow-driven feeds are bootstrapped, ingested, and recovered.

  **Backfill correctness — `time_us` now reflects record `createdAt`.** Backfilled records previously had `time_us` set to ingest time, which silently broke any time-ordered query and made `feed_items` snapshots taken right after a backfill useless. The canonical time is parsed from the record's `createdAt` (clamped to now to defuse user-supplied future timestamps) and used as `time_us`. Per-collection override via the new `CollectionConfig.timeField` (set to `false` to keep ingest time, e.g. for collections without a time field).

  **`feed_backfills.completed` no longer falsely marks success.** The wrapper used to mark `completed = 1` even when the underlying follow walk timed out or returned zero, locking users into a permanently empty feed. The flag now flips only after `backfills.completed = 1` is observed for the follow collection. New `retries`, `last_error`, and `started_at` columns mirror the existing `backfills` schema and let stuck rows be re-armed after `BACKFILL_STALE_MS`.

  **Feed bootstrap moved out of the request path.** `getFeed` no longer blocks on a synchronous PDS walk. Instead it claims the `feed_backfills` row and schedules `runFeedBackfill` via `c.executionCtx.waitUntil` (Cloudflare Workers) or fire-and-forget on Node/Bun. First request returns whatever `feed_items` already has; subsequent requests reflect the full backfill once it lands. Live fanout (which adds a new follow's last 100 posts on the spot) makes the empty first response uncommon in practice for already-active users.

  **Per-target item caps.** `FeedConfig.targets` now accepts `string | { collection, maxItems? }`, and pruning partitions by `(actor, collection)` so a high-volume target (e.g. RSVPs) can't squeeze a low-volume one (e.g. events) out of the cap. `pruneFeedItems` accepts either a global cap (legacy) or `Map<collection-NSID, cap>`; jetstream/persistent ingest cycles now compute the per-collection map via `buildFeedTargetCaps`.

  **Subject filter for follow ingest + backfill.** New `CollectionConfig.subjectField` — when set, ingest drops records whose subject DID isn't already in `identities`. For a typical bsky user with 2k follows but only 10 pointing at known DIDs, this trims storage by ~200x. Applied identically in live jetstream filtering and per-page during backfill.

  **`app.bsky.*` defaults to `discover: false`.** Any collection whose NSID lives under `app.bsky.*` and doesn't explicitly set `discover` is treated as dependent — preventing a footgun where forgetting `discover: false` on `app.bsky.graph.follow` would persist every follow on the network.

  **Auto-add follow collection.** `FeedConfig.follow` is now optional and defaults to `"follow"` (auto-added with NSID `app.bsky.graph.follow`, `discover: false`, and `subjectField: "subject"`) when no feed declares it. `feeds: { home: { targets: ["post"] } }` now produces correct behavior with no explicit follow plumbing.

  **Constellation reverse-lookup (opt-out, default on).** When a DID first appears in `identities` via a discoverable event, contrail queries [Constellation](https://constellation.microcosm.blue/) for follow records pointing at that DID and ingests synthesized rows for any follower already in `identities`. Lets newcomers immediately surface in existing users' feeds without per-follower PDS walks. Disable with `constellation: false` or `constellation: { enabled: false }`. Sends `User-Agent: contrail/<namespace>` per Constellation's request that callers identify themselves.

  **Wire-level `collection` param accepts NSIDs.** `getFeed` now matches the generated lexicon enum: the `collection` parameter is interpreted as a full NSID and translated to the short name internally. Short names are still tolerated for backwards compatibility.

## 0.4.2

### Patch Changes

- 8513b3e: small fixes

## 0.4.1

### Patch Changes

- 0e6ba77: update cli

## 0.4.0

### Minor Changes

- 469bf65: unify the per-space marker field on records as `space` everywhere. previously `listRecords` / `getRecord` HTTP responses used `space: <spaceUri>` while watch events and `WatchRecord` exposed it as `_space`. the underscored form was inconsistent with the surrounding fields (`uri`, `cid`, `did`, etc.) and forced consumers to remember which path produced which name.

  **breaking.** anywhere you read `r._space` on a `WatchRecord` (or a watch event payload's `record._space` / `child._space`), rename to `r.space`. drop-in.

  ```ts
  // before
  if (record._space) ...

  // after
  if (record.space) ...
  ```

  no migration needed for `listRecords` / `getRecord` consumers — that path was already `space`.

- 469bf65: permissioned spaces now use the `ats://` scheme instead of `at://`. tracks the [permissioned data spec](https://dholms.leaflet.pub/3mhj6bcqats2o), which floats `ats://` as a distinct scheme so spaces can't be confused with atproto record URIs at any layer (logs, query params, dispatch, error messages).

  ```
  - at://did:plc:alice/com.example.event.space/birthday
  + ats://did:plc:alice/com.example.event.space/birthday
  ```

  what changed:

  - `buildSpaceUri` / `parseSpaceUri` (`@atmo-dev/contrail`) emit / accept `ats://`. anything else returns `null` from `parseSpaceUri`.
  - generated lexicons no longer claim `format: "at-uri"` on `spaceUri` params, on the `space` record-output field, or on `spaceView.uri` — they're plain `string`. (atproto's `at-uri` format would reject `ats://`.) regenerate committed `lexicons/generated/*` with `contrail-lex generate`; downstream `lex-cli generate` then emits `v.string()` instead of `v.resourceUriString()` for those fields.
  - realtime topics are unchanged in shape (`space:<uri>`), but `<uri>` is now an `ats://` URI.
  - record URIs (the `uri` on a record, the `appPolicyRef` field, `notifyOfUpdate` payloads) keep `at://` — those are still atproto record URIs.

  **breaking.** anywhere you build a space URI by string concatenation (`` `at://${did}/${type}/${key}` ``), switch to `ats://` or call `buildSpaceUri()`. anywhere you persist space URIs in your own DB, migrate (`UPDATE … SET space_uri = REPLACE(space_uri, 'at://', 'ats://') WHERE space_uri LIKE 'at://%'`).

## 0.3.0

### Minor Changes

- f8fa672: align the `listRecords` / `getRecord` response envelope with atproto's `com.atproto.repo.*`. the field that carries the record value is now `value`, not `record`.

  **before** (contrail-specific):

  ```jsonc
  { "records": [{ "uri", "did", "collection", "rkey", "cid", "record": {...}, "time_us" }] }
  ```

  **after** (atproto-compatible plus extras):

  ```jsonc
  { "records": [{ "uri", "cid", "value": {...}, "did", "collection", "rkey", "time_us" }] }
  ```

  changes:

  - `#record` def now requires `["uri", "cid", "value"]` (matches atproto's standard `com.atproto.repo.listRecords#record`). `did`/`collection`/`rkey`/`time_us` remain in the response but are optional.
  - `getRecord` top-level output requires `["uri", "value"]` (matches atproto's `com.atproto.repo.getRecord`).
  - profile entries in `?profiles=true` responses use `value` instead of `record` for the profile record body.
  - realtime watch events (`record.created`, `snapshot.record`, `hydration.added`) — the inner record payload's body field is now `value`.
  - `@atmo-dev/contrail-sync`: `WatchRecord.value` (was `record`); `addOptimistic({ value })` (was `record`).

  **breaking.** anywhere you read `r.record` from a contrail response, rename to `r.value`. anywhere you call `addOptimistic({ record: ... })`, switch to `addOptimistic({ value: ... })`. regenerate committed `lexicons/generated/*` in each deployment — the new shape will be advertised on next `contrail-lex generate` run.

- b81038c: rename `contrail.sync()` → `contrail.backfillAll()` and emit progress via `config.logger` by default.

  the method previously returned `{ discovered, backfilled }` but emitted no output, so callers had to wire up their own `onProgress`. it now logs discovery + throttled backfill progress + final summary through `config.logger` (defaults to `console`). supplying `onProgress` still takes over, and passing a no-op logger silences it.

  also renames the internal `backfillAll` function (in `src/core/backfill.ts`) to `backfillPending` to reduce confusion with the new public method. not publicly exported, so no user-facing impact.

  adds a `contrail` CLI bin with a `backfill` subcommand so workers deploys don't need a local script file at all:

  ```json
  "scripts": {
    "backfill":        "contrail backfill --config src/config.ts",
    "backfill:remote": "contrail backfill --config src/config.ts --remote"
  }
  ```

  auto-detects `contrail.config.ts`, `app/config.ts`, or `src/lib/contrail/config.ts`; loads TS configs via `jiti` (no tsx hook required). flags: `--config`, `--remote`, `--binding <name>`, `--concurrency <n>`.

  the underlying helper is also exported at `@atmo-dev/contrail/workers` for embedded use:

  ```ts
  import { backfillAll } from "@atmo-dev/contrail/workers";
  await backfillAll({ config, remote: true });
  ```

  `wrangler` is an optional peer dep — only imported at runtime when the cli/helper is called.

  breaking: `contrail.sync()` is gone; rename callsites to `contrail.backfillAll()`. signature and return shape unchanged.

- ad3a61d: add `contrail dev` — local dev wrapper for cloudflare workers deployments.

  replaces `wrangler dev --test-scheduled` + a separate cron-trigger script with one command. on start it:

  1. connects to your local D1 via wrangler's `getPlatformProxy`, inspects state
  2. prompts to run `backfillAll` if no completed backfills exist yet
  3. prompts to run `refresh` if the ingest cursor is older than 60 minutes (configurable with `--stale-after`)
  4. spawns `wrangler dev --test-scheduled`
  5. fires `GET /__scheduled?cron=...` every 60 seconds so the cron actually runs in local dev (wrangler's scheduler only works in deployed production)

  flags: `--cron <expr>` (default `"*/1 * * * *"`), `--stale-after <min>` (default 60), `--yes` to auto-accept prompts, plus the standard `--config` / `--root` / `--binding`.

  prompts are skipped in non-TTY environments (default-declined).

  also adds `--yes` to the CLI-wide arg parser.

- ad3063a: two new DX pieces:

  **`@atmo-dev/contrail/worker`** exports `createWorker(config, options?)` — a prebuilt Cloudflare Workers entry that collapses the ~12-line `{ fetch, scheduled }` boilerplate to one line:

  ```ts
  import { createWorker } from "@atmo-dev/contrail/worker";
  import { config } from "./contrail.config";
  import { lexicons } from "../lexicons/generated";

  export default createWorker(config, { lexicons });
  ```

  options: `binding` (D1 binding name, default `"DB"`), `lexicons` (see below), `onInit` (one-shot app-specific setup).

  **`/xrpc/<ns>.lexicons` endpoint + `contrail-lex pull-service`** lets consumer apps typegen against a deployed contrail over HTTP, no PDS or DNS required:

  - `contrail-lex generate` now emits a barrel `lexicons/generated/index.ts` that imports every lexicon the deployment speaks: generated + pulled + custom. The pulled lexicons are needed so consumer typegen can resolve `$ref`s out of the generated schemas.
  - Pass `{ lexicons }` to `createWorker` (or `createHandler(contrail, { lexicons })`) and the service exposes them at `GET /xrpc/<namespace>.lexicons`.
  - From a consumer app:
    ```bash
    contrail-lex pull-service https://my-contrail.dev/xrpc/com.example.lexicons
    # or
    contrail-lex pull-service https://my-contrail.dev --namespace com.example
    ```
    Fetches the manifest, writes each lexicon under `lexicons/pulled/`. Then `npx lex-cli generate` emits TS types.

  Path 1 of 4 of a set of DX improvements — path 2 (consumer typegen) works end-to-end but assumes the operator has regenerated. Paths 3 (one-command deploy) and 4 (fully vendored worker) are deferred.

- b81038c: add `refresh` — a "catch-up" CLI + method that reconciles every known DID's PDS against the DB and reports what was missed.

  unlike `backfillAll`, it ignores the `backfills` state table and sweeps fresh. useful after jetstream outages or after leaving a dev deployment idle for days.

  each record in each configured collection is classified as:

  - **missing** — PDS has it, DB doesn't
  - **stale update** — DB has it with a different CID, _and_ the DB row was written before the ignore window (default 60s, configurable)
  - **in sync** — same CID, or DB row is within the ignore window

  ```bash
  pnpm contrail refresh                   # totals
  pnpm contrail refresh --by-collection   # + per-nsid breakdown
  pnpm contrail refresh --ignore-window 30
  ```

  programmatic: `contrail.refresh({ ignoreWindowMs, concurrency })` returns per-collection stats + totals. also exported from `@atmo-dev/contrail/workers` as `refresh()` for wrangler-backed deployments.

  safe to run repeatedly — each pass converges toward zero. not a replacement for `ingest` / `runPersistent` (walks every user's history, which is expensive); use for after-outage reconciliation or dev-idle catch-up.

  also extends `ExistingRecordInfo` with an `indexed_at: number | null` field so callers using `lookupExistingRecords` can inspect per-row freshness without a second query.

### Patch Changes

- 3ee5ed4: tighten spaces ACL: owners no longer bypass the "own-record" rule on delete. everyone in the member list — owner included — can only delete records they authored.

  before: owner calling `space.deleteRecord` on someone else's record returned `200 { ok: true }` (ACL passed, but the adapter's SQL was already scoped to `did = caller`, so no rows were actually deleted — the response lied).

  after: that same call returns `403 { error: "Forbidden", reason: "not-own-record" }`. honest response; no behavior change at the storage layer.

  to wipe someone else's records in a space you own, delete the space itself.

## 0.2.0

### Minor Changes

- 97bd494: split packages, monorepo

## 0.1.1

### Patch Changes

- ef42ef2: remove transfer ownership

## 0.1.0

### Minor Changes

- 247d1fc: add permissioned data stuff, change endpoints, add lexicon publishing

## 0.0.8

### Patch Changes

- e2a5e77: update profiles

## 0.0.7

### Patch Changes

- 409223a: make notify endpoint safer, more fixes

## 0.0.6

### Patch Changes

- c6f82da: add postgres adapter and example

## 0.0.5

### Patch Changes

- 4c8153b: testing trusted publishing
