# Configure and query

Each entry in `collections` generates typed `getRecord` and `listRecords` XRPC methods.

```ts
// contrail.config.ts
import type { ContrailConfig } from "@atmo-dev/contrail";

export default {
  namespace: "com.example",
  // Recommended for new apps. Omit labels to opt out.
  labels: {
    sources: [{
      did: "did:plc:ar7c4by46qjdydhdevvrndac",
      scope: "accounts",
      subjects: "known",
      enforce: true,
      backfill: false,
    }],
  },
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

This opts into [Bluesky account labels](./advanced/labels.md#account-coverage). Contrail hides known accounts with `!takedown` or `!hide` in built-in queries. Other labels, including `!warn`, are for your UI. [Account lifecycle events](./advanced/moderation.md#account-lifecycle) apply independently, even without `labels`.

## Generated parameters

| Config | Query parameter | Notes |
| --- | --- | --- |
| `queryable: { mode: {} }` | `mode` | Exact match; indexed on `(field, time_us DESC, uri ASC)` |
| `queryable: { startsAt: { type: "range" } }` | `startsAtMin`, `startsAtMax` | Single-field range index |
| `queryable: { startsAt: { type: "range", actorIndex: true } }` | same | Also indexes `(did, field, time_us DESC, uri ASC)`, for lists of one actor's records filtered or sorted by the field |
| `searchable: ["name", ...]` | `search` | Full-text search (D1, PostgreSQL, SQLite with FTS5) |
| `relations.rsvps` | `rsvpsCountMin`, `hydrateRsvps` | Counts and hydrates child records pointing at this record |
| `groups.going` | `rsvpsGoingCountMin` | Count filter for one grouped relation value |
| *(top level)* `graphs: true` | `networkOf`, `graph` | Only records by accounts a DID follows. See [Graphs](./advanced/graphs.md) |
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

`excludeRepos` (top level, beside `collections`) keeps named accounts out of the index in every collection. Their records are never stored by any admission path: Jetstream ingest, the persistent consumer, PDS backfill, the Alluvium bootstrap, `notify` and actor read-through. Nothing is written for them, not even a tombstone, an identity or a backfill row.

```ts
excludeRepos: {
  // Checked in memory; tens of thousands of DIDs are fine.
  dids: ["did:plc:oql6ds5vnff4ugar6rruliwd", "did:plc:e24okfpxr7ctcbmruijop5gp"],
  // Every account hosted on these PDSes (http(s) origin or bare host), e.g. Bridgy Fed.
  pds: ["https://atproto.brid.gy"],
},
```

- **`dids`** is a strict in-memory rule with no I/O. Live sources drop these commits before buffering, discovery never queues them, and a PDS backfill retires their queued work without resolving them. A DID cannot be both excluded and listed in a collection's `repos` or in `moderation.moderators`.
- **`pds`** needs each author's PDS. It is resolved once per author: from memory, then the newest of `repo_hosts` (created only when `pds` is set) and `identities`, then one identity lookup saved in `repo_hosts`. A later PDS fetch for an admitted author reuses that lookup. Only authors with something to store are looked up: deletes, and dependent-collection records from accounts the index does not know (network-wide profile and follow traffic), are decided from saved state only. A scheduled ingest cycle makes at most 100 lookups. Listing known DIDs in `dids` as well (for Bridgy Fed, from `com.atproto.sync.listRepos` on its PDS) skips their lookups.
- **Resolver failure.** In live ingest, `notify` and read-through, an author whose PDS cannot be resolved is **admitted**. It is looked up again on a later record after five minutes. Live sources do not redeliver, so an outage must not lose records; a few excluded records slipping through is the cheaper failure. After 16 consecutive failures, lookups pause for a minute. The Alluvium bootstrap instead waits out a run of failures (rate limit or outage) with backoff for up to ten minutes per batch before admitting.
- **Diagnostics.** Records dropped by ingest are counted as `excluded_repository` in the ingest diagnostics and in the Jetstream cycle summary. A PDS backfill retires excluded work without counting records (it never fetches them), and `notify` reports `repository excluded from this index: <did>` in `errors`.
- **Interaction with `recordFilter`.** A record that fails `recordFilter` is counted as `record_filter`, not `excluded_repository`, unless the author is in `dids`. `recordFilter` runs first, so a rejected record costs no lookup.

**Changing the list on a populated database.** `excludeRepos` is an admission rule only, so no rebuild is needed. Adding an account stops new records from being stored; existing rows stay until you delete them. Removing an account admits its new records, but its history is not backfilled; queue a targeted backfill if you need it. A saved PDS decision is refreshed when the account's `identities` row is (an identity is re-resolved once it is a day old: when ingest applies a record from its account, when the account is looked up by its current handle, or when a read hydrates its profile). To force a new decision, delete its `repo_hosts` row and restart the process (the decision is also held in memory).

**Dependent records.** Records in other accounts that point at an excluded account's records (likes, recommends, subscriptions) are still stored and counted. The exception is a `discover: false` collection with a `subjectField`: its records pointing at an excluded account are dropped as `unknown_subject`, because that account is never known.

## Profiles & custom queries

- `profiles`: defaults to `["app.bsky.actor.profile"]`. Pass `[]` to disable profile hydration or pass custom profile NSIDs.
- `queries`: register custom read-only XRPC queries with `pipeline` (filters/hydration) or raw SQL handlers. In raw SQL, filter with `visibleRecordSql(alias)` to enforce moderation.

## Lexicon resolution order

Checked-in Lexicons resolve in this order (first match wins):

1. `lexicons/custom/` — hand-edited schemas
2. `lexicons/pulled/` — schemas fetched by `@atcute/lex-cli pull`

Next: [Deploy to Cloudflare Workers & Node](./04-deploy-cloudflare.md).
