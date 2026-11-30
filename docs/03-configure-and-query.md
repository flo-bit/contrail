# Configure and query

Each entry in `collections` generates typed `getRecord` and `listRecords` XRPC methods.

```ts
// contrail.config.ts
import type { ContrailConfig } from "@atmo-dev/contrail";

export default {
  namespace: "com.example",
  collections: {
    event: {
      collection: "community.lexicon.calendar.event",
      queryable: {
        mode: {},
        startsAt: { type: "range" },
      },
      searchable: ["name", "description"],
      relations: {
        rsvps: {
          collection: "rsvp",
          groupBy: "status",
          groups: {
            going: "community.lexicon.calendar.rsvp#going",
          },
        },
      },
    },
    rsvp: {
      collection: "community.lexicon.calendar.rsvp",
      queryable: {
        status: {},
        "subject.uri": {},
      },
      references: {
        event: { collection: "event", field: "subject.uri" },
      },
    },
  },
} satisfies ContrailConfig;
```

## Generated parameters

| Config | Query parameter | Notes |
| --- | --- | --- |
| `queryable: { mode: {} }` | `mode` | Exact match; indexed on `(field, time_us DESC, uri ASC)` |
| `queryable: { startsAt: { type: "range" } }` | `startsAtMin`, `startsAtMax` | Single-field range index |
| `searchable: ["name", ...]` | `search` | Full-text search (D1, PostgreSQL, SQLite with FTS5) |
| `relations.rsvps` | `rsvpsCountMin`, `hydrateRsvps` | Counts and hydrates child records pointing at this record |
| `groups.going` | `rsvpsGoingCountMin` | Count filter for one grouped relation value |
| `references.event` | `hydrateEvent` | Hydrates the current indexed target record at `field` (not historical strongRef CIDs) |

Dotted field paths become camelCase (`subject.uri` → `subjectUri`). Every `listRecords` method also supports `actor` (DID or handle), `sort`, `order`, `limit` (1–200, default 50), `cursor`, and `profiles`.

## Querying

```ts
const res = await contrail.get("com.example.event.listRecords", {
  params: {
    mode: "in-person",
    startsAtMin: new Date().toISOString(),
    rsvpsGoingCountMin: 5,
    sort: "startsAt",
    order: "asc",
    hydrateRsvps: 3,
    profiles: true,
    limit: 20,
  },
});

if (!res.ok) throw new Error(`Contrail returned ${res.status}`);
const { records, profiles, cursor } = res.data;
```

Each item in `records` has `uri`, `cid`, `value` (the raw record body), plus any hydrated relations/references. Profiles are deduplicated in the top-level `profiles` array. Pass `cursor` back to fetch the next page.

## Collection options

| Option | Behavior |
| --- | --- |
| *(default)* | Relay-discover repositories and admit their records (`app.bsky.*` defaults to `discover: false`) |
| `discover: false` | Index only for already-known repositories |
| `repos: ["did:plc:..."]` | Exclusive publisher allowlist (non-empty unique DIDs; cannot combine with `discover`). Changing or removing a scope later requires rebuilding the database. |
| `recordFilter: (rec) => boolean` | Drop non-matching records on ingest. Set `recordFilterTombstones: false` to avoid storing tombstones for never-indexed records. |
| *(top level)* `excludeRepos: { dids, pds }` | Never store records from these accounts, or from accounts on these PDSes, in any collection. See [Excluding repositories](#excluding-repositories). |
| `validate: true` | Validate incoming records against your bundled Lexicons before indexing |
| `timeField` | Record field used for default chronological ordering (defaults to `"createdAt"`, or `false` to use ingest time) |

**`repos` semantics:** `repos` is an exclusive publisher allowlist, not a seed list. Initialization queues only those DID/collection pairs for backfill without relay discovery or enqueuing dependent collections, and `notify`, actor read-through, and Alluvium imports enforce the same allowlist. Reordering the same DIDs or adding a new empty scoped collection is allowed; changing or removing an existing allowlist requires rebuilding the database.

## Excluding repositories

`excludeRepos` (top level, beside `collections`) keeps named accounts out of the index in every collection. Their records are dropped before anything is stored, on every admission path: Jetstream ingest, the persistent consumer, PDS backfill, the Alluvium bootstrap and `notify`. A dropped record writes no row (no tombstone) and is counted as `excluded_repository` in the ingest diagnostics and the Jetstream cycle summary.

```ts
excludeRepos: {
  // Checked in memory; tens of thousands of DIDs are fine.
  dids: ["did:plc:oql6ds5vnff4ugar6rruliwd", "did:plc:e24okfpxr7ctcbmruijop5gp"],
  // Every account hosted on these PDSes (origin or bare host), e.g. Bridgy Fed.
  pds: ["https://atproto.brid.gy"],
},
```

- **`dids`** is a hard rule with no I/O. A PDS backfill retires queued work for these accounts without fetching them, and `notify` refuses them with `repository excluded from this index: <did>` in `errors`.
- **`pds`** needs each author's PDS. It is resolved once per author: from memory, then the `repo_hosts` table (created only when `pds` is set) or `identities`, then one identity lookup whose result is saved in `repo_hosts`. Later records from that author cost nothing. Only authors with something to store are looked up, so the first pass over a large Alluvium snapshot does one lookup per new author. Listing known DIDs in `dids` as well (for Bridgy Fed, from `com.atproto.sync.listRepos` on its PDS) skips those lookups.
- If the PDS cannot be resolved (lookup fails or times out), the author is **admitted**, not dropped, and looked up again on a later record after a backoff. Live sources do not redeliver, so a lookup outage must not lose records; a few excluded records slipping through is the cheaper failure. After a run of failures, lookups pause for a minute.
- The saved PDS is not refreshed: an account that later moves onto or off an excluded PDS keeps its first decision. Clear its `repo_hosts` row to decide again.

**Changing the list on a populated database.** `excludeRepos` is an admission rule only. Adding an account stops new records from being stored; existing rows stay until you delete them. Removing an account admits its new records, but its history is not backfilled; queue a targeted backfill if you need it. No rebuild is needed either way. Records in other accounts that point at an excluded account's records (likes, recommends, subscriptions) are still stored and counted.

## Profiles & custom queries

- `profiles`: defaults to `["app.bsky.actor.profile"]`. Pass `[]` to disable profile hydration or pass custom profile NSIDs.
- `queries`: register custom read-only XRPC queries with `pipeline` (filters/hydration) or raw SQL handlers. In raw SQL, filter with `visibleRecordSql(alias)` to enforce moderation.

## Lexicon resolution order

Checked-in Lexicons resolve in this order (first match wins):

1. `lexicons/custom/` — hand-edited schemas
2. `lexicons/pulled/` — schemas fetched by `@atcute/lex-cli pull`

Next: [Deploy to Cloudflare Workers & Node](./04-deploy-cloudflare.md).
