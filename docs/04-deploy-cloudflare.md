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

A run has no fixed number of records. It reads, saves, and reads again while there is a backlog, time and requests.

**A read.** A run opens a connection to Jetstream at the saved position and reads until the connection ends, the time to read is over, or the read is full: 2,000 records, 4 MiB of record JSON, 500 account events or 20 known-account lookups. A connection that is up to date stays open, so such a read lasts until the time to read is over. The connection is closed before anything is written, so nothing is held in memory while the database works.

**Saving.** What was read is saved in parts of up to 50 records. Each part is one transaction that also saves the handle changes and account events up to there and the position it reaches. Right after it the authors of that part are followed up on: an author without an identity from the last 24 hours is looked up, four at a time, and with feeds a newly known actor gets its followers from Constellation. A run that fails or is stopped keeps every part before, and the next run reads on from there.

**Reading again.** If the read was full, more is waiting. The run then opens a new connection at the position it just saved and reads again. It does not when the read ended for another reason (the connection closed, or the time to read was over, which is how a read at the live edge ends), when not everything was saved, when the position did not move, or when the read brought only events without a `witnessedAt` with several services configured. If the source fails such a further read, the run ends with what it saved, and the next run meets the failure.

**One budget for all of it.** Neither is renewed for a further read.

- Time: a run reads during the first 25 seconds (`maxDrainMs`), in as many reads as fit, and saves until 30 seconds after that. The default target is 55 seconds. A transaction or Constellation backfill already in progress can finish later.
- Requests: every database call, identity lookup, Constellation request and connection to Jetstream is counted as it is made, 800 by default (`maxRequests`). A run cannot ask the platform how many it has left, so tell it: set `maxRequests` below what your plan leaves for ingestion to allow for overruns. With feeds the default is what a run could already use before it read on; without feeds that was about 525, so such a run can now make more.
- Memory: one read is held at a time, and released before the next.

A further part is saved only if one that takes as long as the last would end in time, and if the requests left cover what it may cost. That is 8 for the part, and for each of its authors that was not looked at in this run what a new one may cost: 3, with feeds 13, with `excludeRepos.pds` 2 more, and never less than an author of the last part did cost. With feeds 12 more are kept for pruning the feeds after a read. When that does not fit, the part is made smaller, down to one record, and one database call first asks which of its authors have a fresh identity, since those cost nothing. So a run uses its requests up to the last author that fits, and skips no lookup for them. A further read starts only if the connection, a part like the last and one new author fit. What is not saved is read again in the next run.

`maxRequests` is a target, not a hard limit:

- It counts calls, not statements. A batch of statements is one database call, whatever it holds: the 12,750 records below are 795 requests and about 4,800 SQL statements, with feeds more. If your platform limits statements, check that separately.
- The first part of a run is always saved in full, whatever it costs, so a small budget still moves on by 50 records a run. Its lookups stop at the budget, and the summary counts those left out (`identity_lookups_skipped`). Its Constellation requests do not stop: 50 new actors with feeds and known followers make about 450 requests.
- With feeds, the 13 requests an author cover one page of followers from Constellation, also when all 100 of them are known here and their follows are stored. An actor with more pages costs more, and the pages are not bounded: a part of 50 actors with 20 pages each makes about 3,100 requests. After such an actor the run takes the next ones to cost as much.
- Feed pruning reserves 12 requests per read. After a read with many distinct known authors, pruning took about 50 requests in local tests, bringing one run to 835 against a target of 800.
- A lookup for `excludeRepos.pds` is counted as two requests, whatever it took, so such a run can end below its requests.

**Limits you set.** `maxCandidates`, `maxSerializedBytes`, `maxAccountUpdates`, `maxActorLookups` and `maxIdentityUpdates` have no default for the run. One that you set holds for the whole run, across its reads: a run may save less. `maxSerializedBytes` is a threshold: the record that crosses it is still kept, once in each read, so a run can go over by one record a read. `maxAccountUpdates` is also a threshold. Repeated events for one actor can count separately, and resolving a batch of pending accounts can take the count past the threshold. `maxCandidates` remains a hard ceiling when set. Pass them as `scheduledIngest` to `createWorker`, or as the first argument of `contrail.ingest()`.

**What that comes to.** Measured on a local database, with a simulated clock where a time is given:

| In one run | Records | Requests |
|---|---|---|
| 7 authors that are known, one collection | 12,750 | 795 |
| The same with two collections and a relation count | about 11,000 | 800 |
| 5,000 authors that are known | 11,150 | 795 |
| The same with feeds | 6,700 | about 765 |
| Every record by a new author | 370 | about 790 |
| The same when the resolver has no answer and the directory is asked | 250 | about 795 |
| The same with feeds, followers not known here | 230 (no followers) or 140 (a full page) | about 780 |
| The same with feeds, 1 to 10 followers of each known here | 80 | about 780 |
| The same with feeds, 100 followers of each known here | 60 | about 795 |

A new author costs a lookup and a write. With feeds it also costs a Constellation request for each page of followers and two database calls, and when followers on the page are known here, storing their follows and pruning their feeds: about 9 requests an author in all, 12 when all 100 of a page are known. Records by many different known authors cost more than by a few, because requests are kept for each author until it is known to need no lookup.

So with one run a minute and 100 ms a request, a run keeps up with about 300 new authors a minute without feeds. With feeds it keeps up with 200 a minute when they have no followers, 100 when they have a page of followers not known here, 75 when up to 10 of them are known, and 50 when all 100 are. More than that waits for the next run, within the requests. With `maxRequests: 2000`, 450 a minute without feeds are kept up with.

CPU time is not part of the budget: Workers do not report it. At the 0.4 to 1.5 ms a record that were measured for ingestion, the 12,750 records above are 5 to 19 seconds. Keep that in mind when you raise `maxRequests`.

A run that reaches a limit of the platform before its own fails, and keeps the parts it saved. The label and moderation cycles that `contrail.ingest()` runs beside the records, and the backfill retries after them, are not counted.

One lookup is cut off after 5 seconds, and none starts after the deadline or without requests left. When a `did:plc` lookup is cut off, the run starts no further lookup, so a resolver that hangs costs a run 5 seconds and not its records. Nothing is saved for an author that was not looked up, so the next record or profile read looks again. Constellation requests of a part that has started are not cut off, because a skipped backfill is not repeated: at most 50 actors, 10 seconds a request.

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
