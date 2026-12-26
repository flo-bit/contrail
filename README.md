# Contrail

> Pre-alpha. Expect breaking changes.

Contrail turns public AT Protocol records into a queryable AppView.

- Backfill from relays/PDSes or [Alluvium](https://backfill.atmo.tools) exports, then stream live updates from Jetstream
- Runs on Cloudflare Workers + D1, or Node.js + SQLite / PostgreSQL / PGlite
- Generates typed `getRecord` and `listRecords` XRPC endpoints with filters, range queries, sorting, full-text search, pagination, relation counts, hydration, and profile/label hydration

## Quick start

```bash
pnpx @atmo-dev/contrail init my-appview
cd my-appview
pnpx @atmo-dev/contrail dev
```

Edit `contrail.config.ts` to pick the collections, queryable fields, relations, and search fields you want to index.

## Docs

1. [Get started locally](docs/01-getting-started.md)
2. [Add the typed client](docs/02-client.md)
3. [Configure and query](docs/03-configure-and-query.md)
4. [Deploy to Cloudflare Workers & Node](docs/04-deploy-cloudflare.md)

**Advanced:** [Graphs](docs/advanced/graphs.md) · [Labels](docs/advanced/labels.md) · [Moderation](docs/advanced/moderation.md) · [Remote D1](docs/advanced/remote-d1.md) · [Several Jetstream services](docs/advanced/jetstream-failover.md)

**Examples:** [Cloudflare Workers + D1](apps/cloudflare-workers/README.md) · [Node + SQLite](apps/sqlite/README.md) · [Node + PostgreSQL](apps/postgres/README.md)

**Private data:** [Spaces](packages/contrail-spaces/README.md) · [Groups](packages/contrail-groups/README.md)

**Contributing:** [Development guide](development.md)
