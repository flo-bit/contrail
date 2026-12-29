# Get started locally

Requires Node.js 22.15 or newer (Node 24 includes SQLite FTS5 for local full-text search).

## 1. Initialize an AppView

Create a starter `contrail.config.ts`:

```bash
pnpx @atmo-dev/contrail init my-appview
cd my-appview
```

Edit `contrail.config.ts` to set your XRPC `namespace` and the collections, queryable fields, relations, and search fields you want to index.

For new apps, we recommend opting into Bluesky account moderation. Add this property to the config object:

```ts
labels: {
  sources: [{
    did: "did:plc:ar7c4by46qjdydhdevvrndac",
    scope: "accounts",
    subjects: "known",
    enforce: true,
    backfill: false,
  }],
},
```

Contrail automatically hides known accounts with `!takedown` or `!hide` once their labels arrive. The backfill CLI checks known accounts before cutover. Live ingestion checks new authors in the background. [Coverage and limitations](./advanced/labels.md#account-coverage).

## 2. Run locally

```bash
pnpx @atmo-dev/contrail dev
```

Contrail creates a resumable SQLite database, backfills historical records from relays/PDSes, streams live Jetstream updates, and serves XRPC at `http://127.0.0.1:8787`:

```bash
curl 'http://127.0.0.1:8787/xrpc/com.example.event.listRecords?limit=10'
curl 'http://127.0.0.1:8787/status'
```

### Fast bootstrap with Alluvium

For non-Bluesky collections, load a pre-built snapshot from [Alluvium](https://backfill.atmo.tools) instead of crawling PDSes:

```bash
pnpx @atmo-dev/contrail dev --alluvium
```

The export arrives as zstd frames, decoded one frame at a time with the runtime's built-in zstd (Node 22.15+, Workers with `nodejs_compat`), or uncompressed where there is none. Live ingestion then follows your configured Jetstream (the official one by default) from a few minutes before the snapshot's time; Alluvium itself has no live stream.

Useful `dev` flags: `--temporary` (disposable DB), `--fresh` (wipe DB on start), `--no-backfill` (serve existing data only), `--port <n>`.

Next: [Add the typed client](./02-client.md).
