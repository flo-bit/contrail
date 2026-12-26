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
`tests/sync-sim/.failures`, git-ignored). Two backfill schedules are on by
default and can be turned off to narrow down a failure:
`CONTRAIL_SIM_STALE_SNAPSHOTS=0` and `CONTRAIL_SIM_ARRIVAL_LAG=0`.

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
| snapshot | `backfillUser` with a fake `listRecords` client | a PDS listing of one repo collection, at or ahead of live, in pages of 1, 2 or 100 records, failed page transactions, a second backfill of a completed collection, a page that commits after live ingestion passed it, a response that arrives after later commits |

`Date` is faked. A live event is received just after it happened, a backfill
request is sent just after the operation its first page is read after, and its
response arrives later. A later page is read from the PDS state at the time
that page was requested.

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

What a green run does not claim: clocks are exact and shared. See Limits.

## Shrinking

`shrink` removes steps and history in halving chunks, then simplifies each
remaining step, keeping a change only if the same invariant still fails.

## Deliberate faults

Four mutants live in the test database wrapper (`lost-delete`, `stale-counts`,
`torn-checkpoint`, `stale-search`). Each must be detected and reduced to at
most 6 operations and 3 steps, and the reduced trace must pass without the
mutant. SQLite only, since they match statement text.

## Findings

Fixed: PDS backfill pages lost ordering against live ingestion. A page was
stamped with the time its response arrived and replaced any durable version,
so a commit made after the PDS read the listing was lost for that record: a
deleted record came back or stayed, an update was reverted or never applied.

- Concurrent form: live ingestion applies the newer operation, then the page
  commits. `repros/stale-backfill-page-*.json`.
- Serialized form, no overlapping writers: the page commits first, then live
  ingestion delivers the newer operation in order. `repros/arrival-stamp-*.json`.
- `tests/sync-backfill-ordering.test.ts` covers both forms for delete and
  update through `runPersistent` and a `fetch`-level PDS, the public
  `listRecords` read-through, the leased `backfillPending` and
  `retryPendingBackfills` paths, repair of older state, equal timestamps and
  clock skew.

The fix: a page is stamped with the time its request was sent, and it replaces
every version received before that moment. Since that moment it keeps only a
commit delivered by the ordered live source; any other observation (a
`notifyOfUpdate` read, a backlink row) is replaced as before. All four repro traces and both schedules now run as plain regressions.

A finding that is still open is encoded so the file states what is right: an
`it.fails` test whose only content is the correct expectation, next to an
ordinary test that fails on setup errors. A repro file for an open finding
lists `openInvariants`, the exact invariant codes it violates.

## Limits

- Single writer per database, no concurrent projectors. The concurrent form of
  the finding is modelled as an interleaving, not as real concurrency.
- Moderation, labels, account events, validation, and the scheduled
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
- Clock skew is not modelled; the simulated clock is exact and shared. One
  skew case is still open and is pinned as `it.fails` in
  `sync-backfill-ordering.test.ts`: in the serialized order, a commit made
  after a backfill request is dropped when this index's clock is ahead of the
  stream's by more than the time from that request to the commit.
- `notifyOfUpdate` is not modelled by the simulator. Its interplay with a
  page is covered by fixed cases N1 to N5 in `sync-backfill-ordering.test.ts`,
  three of them pinned as `it.fails` limits that predate the fix.
- A live commit kept over a page may itself be older than the page's content
  when live ingestion lags the PDS. The index is then behind until live
  delivers the newer commit; the simulator's invariants accept that state.
- Backfill and live ingestion are assumed to stamp with one local clock. A
  backfill run from another host against the same database is not modelled.
- PGlite mode is manual. It is not in any CI job or in `test:postgres`, runs 12
  sequences by default, and skips the coverage assertion and the mutants.

## Several Jetstream instances

`failover.ts`, run by `tests/jetstream-failover-sim.test.ts`
(`pnpm test:sim:failover`, `CONTRAIL_SIM_SEEDS`, `CONTRAIL_SIM_SEED`). One
upstream history is witnessed by up to four fake instances. Each has its own seq
base and step, clock error, delivery delay and retention. Host names point at
instances and can refuse, answer 503, close every connection, never answer, go silent while
connected, or be repointed, also between two connections of one move. The "hard"
incidents add actors in a different order on each instance, clocks minutes apart
and small drains. "Incidents with gaps" have stretches without `witnessedAt` on the
first service and on the instance a name is repointed to, and slower delivery for
long-lived processes.

The real `runIngestCycle` and `runPersistent` run on a simulated clock through
the installed `@bsky/jetstream` client. Only `fetch` and the socket are fake;
cursor resolution follows `ResolveCursor` in bluesky-social/jetstream at
`d895b9d`. The history has commits, deletes, handle changes, account status
changes and moderator actions. Focused incidents include tied witness times,
missing operations, a partial archive, a different display clock, missing account
origin, DID hides, dependent actor admission and 550 to 650 ms per dial and
per HTTP preflight.

After every transaction: the durable seq was delivered by the durable service
(C0), nothing that service holds at or below it is missing (C1), the cursor never
goes back within one service and epoch (C2), known actors have account state
through their latest in-epoch update unless held (C3), a service change also changes the
served epoch (P1), and a served position never goes back within an epoch (P2, P3).
No account that readers saw taken down is shown again by an activation that is not
later (A1), and hidden subjects match account state (A2). The saved proof is an
event the durable host delivered from the checkpoint's instance with exactly
that witnessed time, at or before the saved number (W1, W2), and saving past
it does not count as progress (W3). The harness serializes writes and brackets
each batch with awaited reads including on PGlite. Ticks can race from earlier
reads, but this does not model parallel PostgreSQL connections.
At the end: records, revisions, account state, hidden subjects, handles and
relation counts equal the upstream history (F1 to F5, N1).

An incident with gaps may end where the current service is gone and no other one can
be verified. The end state is checked there as well. It is only excused if
`whyStopped` finds that no host satisfies the search's proof requirements, and
if it keeps failing visibly. The run prints how many ended so, and why.

Handles are written best effort in their own transactions. The simulator knows
which of those failed and skips only the accounts whose last write did.

`tests/jetstream-failover-regressions.test.ts` holds the findings of two
independent reviews and a re-review as fixed cases on the same simulator. An `it.fails` there is
an open limit.

Limits: omissions in each instance are fixed, each actor's own events keep
their order, and clocks have a constant error. Each generated history ends in
steady events. A connected stall alone does not trigger failover. Random incidents deliver
an event in 300 ms or less. Separate cases require progress at 600 ms, and a
synthetic transport exercises a rewind with over 10,000 tied frames.
