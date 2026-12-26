# Development

> Pre-alpha. Expect breaking changes.

## Workspace layout

- `packages/contrail/` — `@atmo-dev/contrail` (core, adapters, Cloudflare Worker helper, CLI)
- `packages/contrail-spaces/` — the Spaces extension, `@atmo-dev/contrail-spaces`
- `apps/cloudflare-workers/` — minimal Worker + D1 example
- `apps/sqlite/` — minimal Node + SQLite + Alluvium example
- `apps/postgres/` — minimal Node + PostgreSQL example
- `apps/benchmark/` — backfill benchmarks and D1 row-cost guardrails

## Commands

Requires Node.js >= 22.15 (Node 24 recommended for SQLite FTS5) and pnpm.

```bash
pnpm install
pnpm typecheck          # typecheck all packages, tests, and example apps
pnpm build              # build packages/*
pnpm test               # unit tests (SQLite + Spaces)
pnpm test:postgres      # PostgreSQL tests via in-process PGlite
pnpm test:built         # smoke tests against built dist/ entrypoints
pnpm test:workerd       # Cloudflare workerd + local D1 smoke tests
pnpm test:cost          # cost-harness unit tests
pnpm bench:cost:ci      # local D1 row-cost ceiling checks
```

The tests of `packages/contrail` must not reach the network. In Vitest, `packages/contrail/tests/network-guard.ts` refuses `fetch`, `WebSocket` and sockets to anything but this machine, and fails the test in which it happened. Mock the request, or pass `networkOverrides`. The Workers of `test:workerd` that ingest records import `tests/workerd/offline.mjs` first for the same reason.

## Releasing

Uses Changesets for the three public packages: `@atmo-dev/contrail`, `@atmo-dev/contrail-spaces` and `@atmo-dev/contrail-groups`:

```bash
pnpm changeset
pnpm changeset version
pnpm release
```

`pnpm release` (CI only) publishes each public package whose version is not on npm yet, via `scripts/release.mjs` instead of `changeset publish`: to `latest`, in a fixed order (core, then Spaces, then Groups), so a package is never out before the peer it needs. `node scripts/release.mjs --dry-run` prints that order and publishes nothing. All packages release regular versions; before 1.0 a minor may change the API. A core minor does not bump `@atmo-dev/contrail-spaces` while its peer range still covers it (`onlyUpdatePeerDependentsWhenOutOfRange`).
