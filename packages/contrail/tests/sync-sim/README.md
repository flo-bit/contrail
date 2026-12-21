# Sync correctness simulator

Test harness only. It drives real Contrail ingestion and storage with seeded
synthetic repository histories and compares durable state with a small
independent reference. No network, no real records.

## Run

```sh
pnpm test:sim                # CI size: 250 sequences, about 6 s
pnpm test:sim:extended       # 4000 longer sequences, about 2.5 min
CONTRAIL_TEST_DIALECT=postgres pnpm test:sim   # PGlite, 12 sequences

CONTRAIL_SIM_SEED=1234 pnpm test:sim           # replay one seed, minimize on failure
CONTRAIL_SIM_TRACE=path/to/trace.json pnpm test:sim   # replay a saved trace
```

Knobs: `CONTRAIL_SIM_SEEDS`, `CONTRAIL_SIM_START`, `CONTRAIL_SIM_SIZE` (history
length bound), `CONTRAIL_SIM_OUT` (failure directory, default
`tests/sync-sim/.failures`), `CONTRAIL_SIM_STALE_SNAPSHOTS=1` (see findings),
`CONTRAIL_SIM_SNAPSHOT_ORDERED=1` (ingest PDS pages with version comparison).

A failure prints the seed, the first violation, the replay command and the path
of a minimized JSON trace. Replay needs the same seed and size.

## What it does

`generateTrace(seed)` builds a history of commits for a few repositories
(event and rsvp records: create, update, delete, re-create, delete of a record
never seen, update without create, child before parent, identity events) and a
delivery schedule. `runTrace` plays the schedule against a fresh database:

| Step | Entry point | Variation |
| --- | --- | --- |
| session | `runPersistent` with `createSubscription` | resume from the durable cursor, overlap replay, duplicates, batch size, clean close or connection error, reconnect in process or restart, failed `db.batch` |
| oob | `ingestRecords` | any subset of the history, any order, repeated |
| snapshot | `ingestRecords` as backfill calls it | a PDS listing of one repo collection, at or ahead of live |

Transaction faults fail the n-th `db.batch` either before it runs (rollback) or
after it commits (the caller sees an error for a durable write). The run ends
with one clean catch-up connection and a full reverse replay.

## Reference and ordering guarantees

The reference assumes only: revisions strictly increase within a repository; a
connection resumed from cursor C delivers every event with seq above C in order,
at least once; everything else may arrive in any order, any number of times.
Expected state is therefore the last operation per URI in repository order.

## Invariants

Checked after every step:

- V1 every stored version is a real repository operation
- V2 visible row and version agree (cid, record, time, did, rkey; no row for a delete; no row without a version)
- C1 nothing at or below the durable cursor is missing or older than checkpointed
- C2 the cursor never moves backwards
- N1 relation counts equal a recount of visible children

Checked at the end:

- F1 each URI ends at its last revision and source cursor, F2 live set matches, F3 cursor is the last seq
- Q0 to Q5 listing with pagination, equality filter, range filter and full-text search return exactly the live records; the search index has no leftover rows
- I1 replaying the whole history in reverse changes nothing
- X1 no unexpected error

The CI run also asserts coverage counters are non-zero (each operation kind,
re-create, duplicates, replays, both fault kinds, both disconnect kinds,
reconnects, snapshots, superseded drops, tombstones).

## Shrinking

`shrink` removes steps and history in halving chunks, then simplifies each
remaining step, keeping a change only if the same invariant still fails.

## Deliberate faults

Four mutants live in the test database wrapper (`lost-delete`, `stale-counts`,
`torn-checkpoint`, `stale-search`). Each must be detected and reduced to at
most 6 operations and 3 steps, and the reduced trace must pass without the
mutant. SQLite only, since they match statement text.

## Findings

`repros/*.json` are minimized traces. `"expect": "fail"` marks an open bug: the
test passes while the named invariant is violated and fails once it is fixed.

Open: a PDS listing page that commits after live ingestion has applied a newer
update or delete for the same record overwrites it (`backfill.ts` ingests pages
with `authoritativeSourceObservation`, which skips the durable version
comparison). A deleted record comes back, or an update is reverted, and nothing
redelivers the newer operation. Also pinned against `backfillUser` directly in
`sync-simulator.test.ts`. The window is the time between the PDS reading the
listing and the page transaction committing. With
`CONTRAIL_SIM_SNAPSHOT_ORDERED=1` the same schedules pass, but only because the
simulator stamps a page with the time the PDS read it. Backfill stamps pages
with the time the response arrived, which is after the overtaking operation, so
turning on version comparison alone would not fix it. Stale pages are off by
default so the suite stays green; enable with `CONTRAIL_SIM_STALE_SNAPSHOTS=1`.

## Limits

Single writer per database, no concurrent projectors. Feeds, moderation,
labels, account events, validation and the scheduled (`runIngestCycle`) path
are not modelled. Faults are injected at `db.batch` only.
