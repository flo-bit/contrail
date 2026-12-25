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

Each run opens one connection to Jetstream at the saved position. It reads until the connection ends, 25 seconds have passed (`maxDrainMs`) or a limit is reached: 2,000 records (`maxCandidates`), 4 MiB of record JSON (`maxSerializedBytes`), 500 account events or 20 known-account lookups. The connection is closed before anything is written.

What was read is saved in parts of 50 records. Each part is one transaction that also saves the position it reaches. A run that fails or is stopped keeps every part before, and the next run reads on from there. Saving stops 15 seconds after the 25 seconds of reading. The rest is read again in the next run.

Pass other limits as `scheduledIngest` to `createWorker`, or as the first argument of `contrail.ingest()`. A full run of 2,000 records makes about 190 calls to D1 with two collections and one relation count. Set a lower `maxCandidates` if your plan allows fewer per invocation.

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
