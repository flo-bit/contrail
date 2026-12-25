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

Each run opens one connection to Jetstream at the saved position. It reads until the connection ends, 25 seconds have passed (`maxDrainMs`) or a limit is reached: 2,000 records (`maxCandidates`), 4 MiB of record JSON (`maxSerializedBytes`), 500 account events or 20 known-account lookups. A connection that is up to date stays open, so such a run reads for the whole 25 seconds. The connection is closed before anything is written.

What was read is saved in parts of 50 records. Each part is one transaction that also saves the handle changes and account events up to there and the position it reaches. Right after it the authors of that part are followed up on: an author without an identity from the last 24 hours is looked up, four at a time, and with feeds a newly known actor gets its followers from Constellation. A run that fails or is stopped keeps every part before, and the next run reads on from there.

A run saves no further part once

- a part as long as the last one would end more than 30 seconds after the 25 seconds of reading, or
- it has followed up on 250 authors.

The first part is always saved. The rest is read again in the next run. So `maxCandidates` is a ceiling, not a promise: a run takes 2,000 records while their authors are known, and about 250 while every record has a new author, whatever `maxCandidates` is. With the defaults a run ends within 55 seconds, before the next one of a cron that runs every minute.

Measured on a local database with two collections and one relation count: 2,000 records by known authors take about 190 calls to D1. Every author that is looked up adds one call to D1 and at least one request to the resolver, and with feeds one to Constellation. With 250 new authors a run makes about 275 calls to D1 and 250 requests, with feeds 290 and 500. If your plan allows fewer calls per invocation, set a lower `maxCandidates`. A run that reaches such a limit fails, and keeps the parts it saved.

Simulated with a lookup of 100 ms and a D1 call of 5 ms, one run a minute, every record by a new author: a run keeps up with 200 records a minute, and with feeds with 150. The limit is about 250, with feeds about 200. Above it, or with a much slower resolver, records wait: up to about 2,000, the size of one read, after which a run no longer waits on the connection and saves for the whole 55 seconds.

One lookup is cut off after 5 seconds, and none starts after the deadline. When a `did:plc` lookup is cut off, the run starts no further lookup, so a resolver that hangs costs a run 5 seconds and not its records. Nothing is saved for an author that was not looked up, so the next record or profile read looks again. Constellation requests of a part that has started are not cut off, because a skipped backfill is not repeated: at most 50 actors, 10 seconds a request.

Pass other limits as `scheduledIngest` to `createWorker`, or as the first argument of `contrail.ingest()`.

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
