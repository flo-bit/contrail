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
`tests/sync-sim/.failures`, git-ignored), and two schedule flags that are off by
default because they hit the open finding below:
`CONTRAIL_SIM_STALE_SNAPSHOTS=1` and `CONTRAIL_SIM_ARRIVAL_LAG=1`.

A failure prints the seed, the first violation, the full replay command and the
path of a minimized JSON trace. A seed replay needs the same size and schedule
flags (the printed command carries them). A trace file is self-contained.

## What it does

`generateTrace(seed)` builds a history of commits for a few repositories
(event and rsvp records: create, update, delete, re-create, delete of a record
never seen, update without create, child before parent, identity events) and a
delivery schedule. `runTrace` plays the schedule against a fresh database:

| Step | Entry point | Variation |
| --- | --- | --- |
| session | `runPersistent` with `createSubscription` | resume from the durable cursor, overlap replay, duplicates, batch size, clean close or connection error, reconnect in process or restart, failed `db.batch` |
| oob | `ingestRecords` | any subset of the history, any order, repeated |
| snapshot | `backfillUser` with a fake `listRecords` client | a PDS listing of one repo collection, at or ahead of live, in pages of 1, 2 or 100 records, failed page transactions, a second backfill of a completed collection |

`Date` is faked and follows the furthest operation handed over, so backfill
stamps each page with a deterministic response arrival time, as production
does. By default the response arrives before the next operation on the PDS.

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
reconnects, backfills, multi-page backfills, superseded drops, tombstones).

What a green default run does not claim: it never lets a backfill response
arrive after a later operation, and never commits a page after live ingestion
passed it. Those two schedules are the open finding and sit behind the flags
above, with fixed cases in `repros/` and `tests/sync-backfill-ordering.test.ts`.

## Shrinking

`shrink` removes steps and history in halving chunks, then simplifies each
remaining step, keeping a change only if the same invariant still fails.

## Deliberate faults

Four mutants live in the test database wrapper (`lost-delete`, `stale-counts`,
`torn-checkpoint`, `stale-search`). Each must be detected and reduced to at
most 6 operations and 3 steps, and the reduced trace must pass without the
mutant. SQLite only, since they match statement text.

## Findings

Open: PDS backfill pages lose ordering against live ingestion. `backfill.ts`
stamps a page with the time the response arrived and ingests it with
`authoritativeSourceObservation`, which skips the durable version comparison.
Any commit made after the PDS read the listing is lost for that record: a
deleted record comes back or stays, an update is reverted or never applied, and
nothing redelivers it.

- Concurrent form: live ingestion applies the newer operation, then the page
  commits and overwrites it. `repros/stale-backfill-page-*.json`,
  `CONTRAIL_SIM_STALE_SNAPSHOTS=1` (first failing seeds: 19, 75, 92, 99, 123; a run stops after five).
- Serialized form, no overlapping writers: the page commits first, and the newer
  operation that live ingestion then delivers in order is dropped as superseded,
  because its source time is older than the arrival stamp.
  `repros/arrival-stamp-*.json`, `CONTRAIL_SIM_ARRIVAL_LAG=1` (first failing seeds: 28, 51,
  72, 85, 93).
- `tests/sync-backfill-ordering.test.ts` pins both forms for delete and update
  through `runPersistent` and a `fetch`-level PDS, plus the public
  `listRecords` read-through and the leased `backfillPending` and
  `retryPendingBackfills` paths.

How open findings are encoded, so the files state what is right:

- Each case has an ordinary test that fails on any setup error, unexpected
  error, or violation outside the finding, and an `it.fails` test whose only
  content is the correct expectation. It is reported as "expected fail" today
  and turns the suite red once the bug is fixed.
- A repro file lists `openInvariants`, the exact invariant codes the bug
  violates. Codes are compared whole, never as substrings. After a fix, delete
  `openInvariants` from the file and remove `.fails` in the ordering test.

## Limits

- Single writer per database, no concurrent projectors. The concurrent form of
  the finding is modelled as an interleaving, not as real concurrency.
- Feeds, moderation, labels, account events, validation, and the scheduled
  (`runIngestCycle`) path are not modelled.
- No dependent collections, so known-actor buffering in `runPersistent` is
  never exercised.
- `flushIntervalMs` is effectively infinite: the timer flush path never runs.
  Flushes happen on batch size and on connection end only.
- A process has one batch size. In a group of in-process reconnects only the
  first session's `batchSize` applies.
- Faults are injected at `db.batch` only, not at reads or at the PDS client.
- Backfill goes through `backfillUser` with an injected client. Bulk
  scheduling, leases, retries and the HTTP client are covered only by the fixed
  cases in `sync-backfill-ordering.test.ts`.
- Clock skew between Contrail and the stream is not modelled; the simulated
  clock is exact.
- PGlite mode is manual. It is not in any CI job or in `test:postgres`, runs 12
  sequences by default, and skips the coverage assertion and the mutants.
