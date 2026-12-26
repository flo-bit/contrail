# Deploy to Cloudflare Workers & Node

## Standalone Cloudflare Worker + D1

From the directory containing `contrail.config.ts` (run `pnpm init` first if there is no `package.json` yet):

```bash
pnpm init
pnpm add @atmo-dev/contrail
pnpm add -D @atcute/lex-cli wrangler typescript
```

Set a stable `orderedSource` in `contrail.config.ts` (keep `epoch` unchanged for the lifetime of the database):

```ts
import type { ContrailConfig } from "@atmo-dev/contrail";

export default {
  namespace: "com.example",
  orderedSource: { source: "jetstream", epoch: "my-appview-v1" },
  collections: {
    // ...
  },
} satisfies ContrailConfig;
```

Generate the Lexicons:

```bash
pnpm contrail lexicons generate --public
```

Create `worker.ts`:

```ts
import { createWorker } from "@atmo-dev/contrail/worker";
import config from "./contrail.config";
import { lexicons } from "./lexicons/generated";

export default createWorker(config, {
  lexicons,
  publicService: { endpoint: "https://my-appview.example.com" },
});
```

Create `wrangler.jsonc`:

```jsonc
{
  "name": "my-appview",
  "main": "worker.ts",
  "compatibility_date": "2026-01-01",
  "d1_databases": [
    {
      "binding": "DB",
      "database_name": "my-appview",
      "database_id": "PASTE_DATABASE_ID_HERE"
    }
  ],
  "triggers": { "crons": ["*/1 * * * *"] }
}
```

Provision D1, deploy, and backfill:

```bash
pnpm wrangler d1 create my-appview   # paste database_id into wrangler.jsonc
pnpm wrangler deploy
pnpm contrail backfill --remote      # or add --alluvium on an empty D1 database
```

Verify the deployment:

```bash
curl https://my-appview.example.com/status
```

When changing config later: re-run `contrail lexicons generate --public`, redeploy, and run `contrail backfill --remote` for new collections.

### What one scheduled run does

A run has no fixed number of records and takes no options. It reads, saves, and reads again while there is a backlog, and starts no work after 50 seconds.

**A read.** A run opens a connection to Jetstream at the saved position and reads until the connection ends, the time to read is over, or the read is full: 2,000 records, 4 MiB of record JSON, 500 account events or 20 known-account lookups. These are fixed. The connection is closed before anything is written, and a read is saved and released before the next one, so a run holds one read at a time. That bounds what a run reads, not the memory of the process: the record that reaches 4 MiB is still kept, up to 500 events can wait for a known-account lookup beside the read, and the set of actors known to dependent collections grows with the actors a reused instance meets (see below).

**Saving.** What was read is saved in batches of up to 50 records. Each batch is one transaction that holds:

- the records,
- the handle changes and account events up to there,
- an identity row for each author that has none, without handle and PDS yet,
- with feeds and Constellation, a marker for each actor the batch makes known,
- the position it reaches.

A run that fails, is stopped by the platform or runs out of time keeps every batch it saved, and the next run reads on after them.

**Reading again.** If the read was full, more is waiting. The run then opens a new connection at the position it just saved and reads again. It does not when the read ended for another reason (the connection closed, or the time to read was over, which is how a read at the live edge ends), when not everything was saved, when the position did not move, or when the read brought only events without a `witnessedAt` with several services. A further read ends two seconds after its last new event, so a run that has read a backlog saves it and does not hold the socket. If the source fails a further read, the run ends with what it saved.

**One deadline.** 50 seconds from the start, including the time to set up. It is when a run stops starting work, not a guarantee of when it ends:

| Until | The run |
|---|---|
| 25 s | reads, in as many reads as fit |
| 40 s | starts batches. The first batch of a run is always saved, however slow the database |
| 50 s | looks up identities and asks Constellation, see below |

What is under way at a boundary finishes. The first batch of a run is saved whenever the read ends, a transaction or a feed prune that has started is not interrupted, and requests are aborted at the deadline only if the code behind them listens (the built-in resolver and Constellation requests do; a lookup through a `networkOverrides.resolver` that does not is no longer waited for). So a run can end after 50 seconds, and with a slow database it can overlap the next run of a cron that fires every minute. Overlapping runs are safe: positions are fenced and markers are only changed by the run that read them. None of this was measured on a platform.

There is no budget of requests and no count of authors. A run that reaches a limit of the platform fails there, keeps the batches it saved, and the next run goes on after them. In a local test with a database that refuses calls after the 200th, three runs each fail visibly and each store more than 2,000 further records.

**After saving.** In the time that is left, and never before a record or a position is saved:

- *Handles and PDS.* Authors whose identity is missing or older than 24 hours are looked up, four at a time, each cut off after 5 seconds. When a `did:plc` lookup is cut off, the run starts no further one, so a resolver that hangs costs a run 5 seconds. An author that is not looked up keeps its row without a handle; its next record brings the lookup, and so does the first profile read that includes it.
- *Followers from Constellation.* The markers are read back, a hundred at a time, and each actor's followers are fetched, four actors at a time. The page an actor has reached is saved after every page that was stored, and its marker is deleted after the last. So an actor that is cut off, by the deadline or because the run dies, goes on at that page; a page that was stored and not yet saved as reached is read once more, which changes nothing. One whose request fails is asked again after a minute, then two, four and so on up to half an hour, and keeps its marker until it succeeds; after three failures in a row a run asks no more. A run starts after the markers the last run started and wraps around, so no actor waits behind the same first ones. Before a marker's actor is asked for, and again before a page of its follows is stored, the run checks that the actor is still wanted: not named by `excludeRepos`, not on an excluded PDS as far as that is saved, and still known here (an identity, a record in a discoverable collection, or a backfill row). If not, the marker is removed and nothing is stored. An account that is only inactive keeps its marker and gets its followers: its records are kept and hidden, not deleted. Lookups for `excludeRepos.pds` of the followers on a page share the run's allowance of 100 and end with the deadline.

So a new author is known from the transaction of its first record: its follows, labels and account events are accepted from then on, as they were after its lookup before. What can come later is its handle, and with feeds the follows that existed before it was known. With `excludeRepos.pds`, the lookup that decides admission still happens before the record is saved, at most 100 a run; an author whose PDS could not be found is admitted as before and gets its identity row from the later lookup, never before.

**What that comes to.** Measured on a local database, with a simulated clock where a time is given:

| Backlog | One run |
|---|---|
| 20,000 records by known authors | all, in 11 reads and about 1,220 database calls |
| The same, 5 ms an event from the source | 5,000: reading takes the 25 s |
| The same, 1 s a database call | 550, then the next run goes on there |
| 20,000 records by 20,000 new authors, lookup 100 ms, database call 5 ms | all stored, about 1,600 looked up in the run, the rest by later records and reads |
| 2,000 records by 2,000 new authors, same pace | all stored, about 1,880 looked up |
| The same with feeds | all stored; lookups and follower backfill share the rest of the run, the backfill finishes in the next runs |

At the live edge, one run a minute, every record by a new author, 100 ms a request and 5 ms a database call, a run keeps up with 450 new authors a minute and looks each up in the same run (42 s). With feeds it keeps up with 200 a minute without followers, and with 150 a minute when each has a full page of followers of which 100 are known here (37 s). When the resolver hangs or Constellation is down or slow, records keep up all the same, and the lookups or backfills wait. These rates are from a simulated clock, not from a deployment.

CPU time is not measured: Workers do not report it. At the 0.4 to 1.5 ms a record that were measured for ingestion, 20,000 records are 8 to 30 seconds of CPU, which can exceed a platform limit before the deadline. Such a run fails as above and keeps what it saved.

**Memory of a reused instance.** For collections that only keep records from known actors (`discover: false`), a scheduled instance keeps the set of actors it has confirmed as known, so that it does not look them up again. That set is not bounded: it grows with the distinct known actors the instance meets while its isolate lives, and it is copied for a read. This is as it was before; without a record limit a long-lived isolate reaches a large set sooner. Scheduled isolates on Workers are usually recycled after a short time.

**Options of earlier releases.** `scheduledIngest` of `createWorker`, and the options of `contrail.ingest()` and `runIngestCycle()` (`maxDrainMs`, `timeoutMs`, `maxCandidates`, `maxSerializedBytes`, `maxAccountUpdates`, `maxActorLookups`, `maxIdentityUpdates`) have no effect any more. These are the options of released versions, and they still compile. Any other key, such as the `maxRequests` of an unreleased build, is ignored and named as well, but is a type error in TypeScript. The warning is logged once for each `Contrail` instance, or for each `IngestState` passed to `runIngestCycle()`; a call of `runIngestCycle()` without a state logs it every time. It names what was passed:

```
[ingest] scheduled ingestion takes no options any more; ignored: maxDrainMs, maxCandidates. A cycle reads on through a backlog within a fixed deadline of 50 s and has no record limit. Remove the options
```

Remove them. What changes for a deployment that had set them:

- `maxCandidates: 250` or `2000`: a run is no longer limited to that many records. It stores a backlog as far as its time goes.
- `maxDrainMs` below 25,000: a run now reads for up to 25 seconds and ends within 50. If the run shares an invocation with other work, check that this fits.
- `maxSerializedBytes` or another bound above the fixed ones: a read does not get larger. A run makes more reads instead.

The cycle summary has new fields `deadline_ms`, `reads`, `candidates_deferred`, `identity_lookups`, `identity_lookups_skipped`, `follower_backfills_completed`, `follower_backfills_deferred` and `follower_backfills_retired`. `max_candidates` and the other `max_` fields show the fixed bounds of a read. `stop_reason` can also be `"save-time"` or `"caught-up"`.

## Embedding in SvelteKit (Cloudflare Workers)

Skip a separate Worker when your SvelteKit app already runs on Cloudflare Workers:

```ts
// src/lib/server/contrail.ts
import { Contrail } from "@atmo-dev/contrail";
import { createHandler } from "@atmo-dev/contrail/server";
import config from "./contrail.config";

export const contrail = new Contrail(config);
export const handleContrail = createHandler(contrail);
```

- Forward `/xrpc/[...path]` to `handleContrail(request, platform.env.DB)` after `await contrail.init(platform.env.DB)`.
- Run `await contrail.ingest({}, platform.env.DB)` from a protected cron endpoint, or use `contrail append-scheduled` on the built Worker bundle so Cloudflare's `scheduled` trigger calls it.

## Node.js (SQLite, PostgreSQL, PGlite)

For long-lived Node servers, use `createHandler(contrail)` with `contrail.runPersistent({ signal })` instead of cron:

- **SQLite (`@atmo-dev/contrail/sqlite`):** `createSqliteDatabase("./data/contrail.sqlite")` — see [apps/sqlite](../apps/sqlite/README.md).
- **PostgreSQL (`@atmo-dev/contrail/postgres`):** `createPostgresDatabase(new pg.Pool({ connectionString }))` — see [apps/postgres](../apps/postgres/README.md).
- **PGlite (`@atmo-dev/contrail/pglite`):** `createPgliteDatabase(new PGlite("./data/pg"))` for embedded Postgres with no server.

## Next steps

- [Feeds](./advanced/feeds.md) — per-actor following timelines
- [Labels](./advanced/labels.md) — labeler subscriptions and author self-labels
- [Moderation](./advanced/moderation.md) — hides, takedowns, account lifecycle, and private reports
- [Remote D1](./advanced/remote-d1.md) — remote D1 backfill, Alluvium cutover, and safe config upgrades
- [Several Jetstream services](./advanced/jetstream-failover.md): moving live ingestion when one is down or stalled
