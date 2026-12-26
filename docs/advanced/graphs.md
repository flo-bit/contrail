# Graphs

Filter any collection to records by accounts someone follows. If Alice follows Bob, `networkOf=<Alice's DID>` returns Bob's records. It does not return Alice's own records or those of her followers.

Graphs are opt-in and work at read time: the records are the ones you already index, filtered by a small local table of who points at whom. Nothing is copied per viewer and no follows are indexed network-wide.

## Configure

```ts
export default {
  namespace: "com.example",
  collections: { event: { collection: "community.lexicon.calendar.event" } },
  graphs: true, // one graph, "follow" = app.bsky.graph.follow
};
```

Or name several:

```ts
graphs: {
  bluesky: "app.bsky.graph.follow",
  watch: { collection: "watch.atmo.graph.follow", default: true },
  custom: { collection: "com.example.follow", subject: "target.did" },
},
```

| Option | Meaning |
| --- | --- |
| `collection` | NSID of the relationship record in the actor's own repository |
| `subject` | Field holding the target DID (default `"subject"`). Only DIDs count; AT URIs and other values are ignored |
| `default` | Use this graph when a query names none. With one graph it is the default anyway. With several and no default, queries must name a graph |
| `maxRecords` | Longest listing one actor may have (default 10,000). A longer one fails the sync, it is never cut short |

The graph collections do not need to be in `collections`, and are not subscribed to on Jetstream.

## Sync on sign-in

Contrail only knows an actor's graph after you sync it. Do that from server code that knows who is signed in:

```ts
// after sign-in, and on later visits (cheap when fresh)
const states = await contrail.syncGraph(session.did);
// [{ graph: "follow", status: "synced", syncedAt: 1766700000000, subjects: 312 }]
```

`syncGraph(actor, { graphs?, maxAgeMs?, timeoutMs? }, db?)` reads the actor's public relationship records from their PDS, every page, and replaces the stored set in one transaction.

- A set younger than `maxAgeMs` (default 10 minutes) is reused with one local read and no request. `maxAgeMs: 0` always fetches.
- It does not throw when a fetch fails. Each graph reports a `status`:

| Status | Meaning |
| --- | --- |
| `fresh` | Reused, no request |
| `synced` | Fetched and applied now |
| `stale` | Refresh failed, was paused after a recent failure, or is running in another request. The last complete set is still served; `error` says why |
| `unavailable` | No complete set exists. `networkOf` reads fail with `GraphNotSynced` |

- A sync is all or nothing. A failed page, a timeout (`timeoutMs`, default 30 seconds), a listing over `maxRecords` or a bad response leaves the previous set untouched.
- Unfollows disappear on the next sync. Duplicate follows of the same account count once. Targets Contrail has never seen are kept, so their records show up once indexed.
- Two syncs of the same actor and graph do not overlap; the second reports `sync already running`. A failed attempt is not repeated for 30 seconds.

`contrail.graphStatus(actor)` returns the stored state without any request.

### First open

On a viewer's first visit, await `syncGraph` before the first `networkOf` read (one PDS listing, typically well under a second for a few hundred follows). If it comes back `unavailable`, show an error or a non-personalized list. Do not show an empty timeline: the read would fail with `GraphNotSynced` anyway.

On later visits you can serve first and refresh behind the response:

```ts
// Cloudflare Workers / SvelteKit on Workers
ctx.waitUntil(contrail.syncGraph(session.did, {}, env.DB));
```

A graph is as fresh as its last sync. A follow made a minute ago appears after the next sync, so call `syncGraph(did, { maxAgeMs: 0 })` right after your app writes a follow.

### From a browser client

If the client talks to a deployed AppView directly, protect a sync procedure with service auth:

```ts
serviceAuth: { audience: "did:web:api.example.com#contrail", methods: ["syncGraph"] },
```

This adds `POST <namespace>.syncGraph` (body `{ graphs?: string[] }`). It always syncs the token's issuer; the request cannot name another account. Without this setting there is no HTTP way to start a sync.

```ts
await contrail.authenticated(pdsClient).post("com.example.syncGraph", { input: {} });
```

## Query

`listRecords` and `pipelineQueries` of every collection take two more parameters:

```ts
const res = await contrail.get("com.example.event.listRecords", {
  params: {
    networkOf: session.did,        // a DID, not a handle
    graph: ["bluesky", "watch"],   // optional; repeatable, results are the union
    startsAtMin: new Date().toISOString(),
    profiles: true,
    limit: 20,
  },
});
```

Over HTTP: `?networkOf=did:plc:...&graph=bluesky&graph=watch`. On the server: `contrail.query("event", { networkOf: did, graphs: ["bluesky"] })`.

The filter is part of the query, before `limit` and the cursor, so pages are full and everything else works as usual: filters, search, sorting, counts, hydration, profiles, labels and moderation. A record by an account in two selected graphs is returned once. Cursors from one selection are meant for that selection.

A request that cannot be answered is refused with status 400, never answered unfiltered or empty:

| `error` | When |
| --- | --- |
| `InvalidGraphQuery` | `networkOf` is not a single DID, a graph alias is unknown, `graph` is given without `networkOf`, a graph is required but not named, or graphs are not configured |
| `GraphNotSynced` | A selected graph has no complete set for this actor (never synced, first sync failed, or the graph's `collection`/`subject` changed since) |

Reads never contact a PDS and never write. An anonymous caller can pass any DID as `networkOf`, but only gets an answer for actors your server has synced. Follows are public data, and `networkOf` is a filter, **not authorization**: it does not prove who is asking and must not gate access to anything. Do not put personalized responses in a shared cache.

`getFeed` does not take these parameters. [Feeds](./feeds.md) keep working as before.

## Custom SQL

`graphSource` gives raw SQL the same membership, checked and parameterized:

```ts
import { graphSource, visibleRecordSql } from "@atmo-dev/contrail";

const source = await graphSource(db, config, { networkOf: did, graphs: ["bluesky"] }, "e");
// source.conditions: ["e.did IN (SELECT ge.subject FROM graph_edges ge WHERE ge.actor = ? AND ge.graph IN (?))"]
// source.params:     [did, "bluesky"]
const rows = await db
  .prepare(
    `SELECT e.did, COUNT(*) AS events FROM records_event e
     WHERE ${source.conditions.join(" AND ")} AND ${visibleRecordSql("e")}
     GROUP BY e.did`,
  )
  .bind(...source.params)
  .all();
```

It throws `GraphQueryError` (`error`: `InvalidGraphQuery` or `GraphNotSynced`) for the same cases as above. A `pipelineQueries` handler can return the source directly, though it rarely needs to: the route already applies `networkOf`.

The table behind it is stable: `graph_edges (actor, graph, subject)`, primary key in that order, one row per distinct target, where `graph` is the alias. Always go through `graphSource` first, or check `graph_sync.synced_at IS NOT NULL` yourself: an actor with no rows may simply not be synced.

## Limits

- **No live updates.** Follows are not streamed. Freshness is the last `syncGraph`.
- **Size.** Up to `maxRecords` records per actor and graph, read 100 per request. An account over the limit cannot use that graph until you raise it.
- **Cost.** A fresh `syncGraph` is one read per graph. A refresh writes only the rows that changed. A `networkOf` read adds two small lookups; the main query still visits index rows in time order until it has a page, so an actor who follows few active authors in a large collection costs more rows than an unfiltered list.
- **Public records only.** Private or Spaces-held relationships are not read.
- **Cleanup.** Rows for a removed graph alias or a deleted account stay until you delete them from `graph_edges` and `graph_sync`.
- With graphs off, nothing here exists: no tables, no parameters, no extra queries.
