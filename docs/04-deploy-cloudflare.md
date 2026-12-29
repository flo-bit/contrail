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

A scheduled run reads from the saved Jetstream position, saves the result in batches, then reads again **only** after hitting a size or lookup limit and saving the entire read with durable progress. A further read can stop after two seconds without another new event. A connection failure on a further read ends the run with the previous checkpoints intact. A pool also stops reading ahead after a read that brought only unstamped events. See [Jetstream failover](./advanced/jetstream-failover.md).

**A read** stops at 2,000 candidate records, 4 MiB of serialized candidates including metadata, 500 retained account transitions, 250 distinct known identity updates or 20 batched actor lookups. The record crossing the byte threshold stays. Up to 500 events awaiting an actor lookup can be held separately. Unrelated identity traffic costs lookups but does not use up the 250 updates. At a limit, the next read resumes from the saved position.

**Each transaction** saves a batch of normally 50 records or fewer, the corresponding handle and account updates, eligible identity placeholders and the position reached. A run interrupted by an error or a platform limit keeps every committed batch. The next run resumes from the durable position, with replay where proof requires it. For `discover: false`, the scheduled writer remembers confirmed actors only for the current read. It checks indexed durable evidence again in the next read. Discoveries within a read still count in source order. Persistent ingestion keeps its own complete set and reloads it when reconnecting at another writer's position. Both writers confirm missing actors against storage before admitting dependent records, including when a peer won the same discovery or a committed write lost its response.

**Known-account labels** are checked during `contrail backfill --remote`, including `--alluvium --profiles`. Retry incomplete checks with `--remote --only labels` before cutover. Keep cron enabled for live changes and new authors. A scheduled cycle can attempt up to 100 `queryLabels` requests, sharing the invocation's external subrequest budget with identity lookups and other work. Workers Free allows 50 external subrequests per invocation. Failed pages back off and retry. See [coverage and progress checks](./advanced/labels.md#account-coverage).

**Account events are batch-local.** A first accepted record can qualify its author's takedown in the same transaction, not in an earlier one. If the author was unknown when that earlier batch was saved, the record can be visible until another account event arrives. See [account lifecycle](./advanced/moderation.md#account-lifecycle).

**Timing targets**, from the start of record ingestion, including its setup:

| Elapsed | Policy |
|---|---|
| 25 s | End source reads |
| 40 s | Start no further save batch after the first |
| 50 s | End best-effort identity enrichment |

These are not hard limits. The first batch can start late. In-flight work, closing a read, optional database optimization, label and moderation work, and the Worker's pending-account retries can extend the invocation. Runs may overlap. The checkpoints fence changes of service, not every concurrent side effect. There is no separate CPU or subrequest budget. A platform limit can still fail a run.

**Identity work.** A new admitted author can be known without a handle. Deletes, records from a `repos`-scoped collection and moderator actions do not add their publishers to this set or trigger identity enrichment or known-actor label jobs. The run remembers up to 20,000 authors for enrichment. It looks up missing or stale identities after saving, four at a time, with a five-second timeout per lookup. A resolver that ignores cancellation can keep running after ingestion stops waiting. A later record can retry skipped authors. With `excludeRepos.pds`, admission lookups still come before saving, up to 100 per run. Undecided repositories remain admissible but get no placeholder until checked.

Both live writers save identity updates with the checkpoint. A known identity event invalidates the old PDS, even when the handle is unchanged. An event without a handle clears the obsolete name and queues resolution. Admission queues missing configured profiles even when a handle is already known. Existing records, tombstones and current `RecordNotFound` entries do not need work. Each drain takes up to 40 authors, prioritizing first attempts with eight slots reserved for retries when both groups are busy. Failures retry after 5, 20 and 80 minutes, then stop until another admission or explicit repair. Persistent ingestion runs one drain at a time outside the checkpoint path and joins it on shutdown. This is best effort: a busy index may build a backlog, but no cron scans the author tables. Use [profile repair](./advanced/remote-d1.md#profile-and-identity-repair) to catch up before cutover.

**Local examples, not deployment estimates.** With SQLite and a mocked source, 20,000 records by known authors without relation counts took 11 reads and 832 database calls. At a simulated 5 ms per source event the run reached 5,000; at a simulated second per database call it reached 750. For 10,000 dependent records by 500 repeat authors, the run made 424 calls including five actor lookups. Actual throughput depends on source delivery, data, CPU and platform limits.

**Breaking change.** Remove `scheduledIngest` from `createWorker` and remove scheduling options, even an empty object, from `contrail.ingest(db?)` and `runIngestCycle(db, config, state?)`. Old options such as `maxDrainMs` and `maxCandidates` are rejected, not silently ignored. If a shorter schedule or a shared invocation depended on them, reschedule or isolate ingestion and allow headroom beyond 50 seconds. The low-level `ingestEvents` helper still returns a single flat read and accepts its own bounds.

The cycle summary reports `deadline_ms`, `reads`, `candidates_deferred`, `identity_lookups` and `identity_lookups_skipped`. The `max_` fields apply to a read. `stop_reason` can also be `save-time` or `caught-up`.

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
- Run `await contrail.ingest(platform.env.DB)` from a protected cron endpoint, or use `contrail append-scheduled` on the built Worker bundle so Cloudflare's `scheduled` trigger calls it.

## Node.js (SQLite, PostgreSQL, PGlite)

For long-lived Node servers, use `createHandler(contrail)` with `contrail.runPersistent({ signal })` instead of cron:

- **SQLite (`@atmo-dev/contrail/sqlite`):** `createSqliteDatabase("./data/contrail.sqlite")` — see [apps/sqlite](../apps/sqlite/README.md).
- **PostgreSQL (`@atmo-dev/contrail/postgres`):** `createPostgresDatabase(new pg.Pool({ connectionString }))` — see [apps/postgres](../apps/postgres/README.md).
- **PGlite (`@atmo-dev/contrail/pglite`):** `createPgliteDatabase(new PGlite("./data/pg"))` for embedded Postgres with no server.

## Next steps

- [DID graphs](./advanced/graphs.md): local relationship snapshots and `networkOf`
- [Labels](./advanced/labels.md) — labeler subscriptions and author self-labels
- [Moderation](./advanced/moderation.md) — hides, takedowns, account lifecycle, and private reports
- [Remote D1](./advanced/remote-d1.md) — remote D1 backfill, Alluvium cutover, and safe config upgrades
- [Several Jetstream services](./advanced/jetstream-failover.md): verified recovery from hard outages
