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

## Syncing

Contrail only knows an actor's graph after it has been synced from their PDS. Two things do that, both only for an actor whose identity your code has established. An anonymous request never does, and there is no setting to make it.

### Automatic, for the viewer's own network

On the server, tell `query` who is signed in:

```ts
const page = await contrail.query("event", {
  networkOf: session.did,
  viewer: session.did,           // from your session, never from the request
  waitUntil: (p) => ctx.waitUntil(p), // optional: Workers, SvelteKit `platform.ctx`
  limit: 20,
});
```

When `viewer` is exactly `networkOf`, the selected graphs are synced as needed:

| Stored set | What happens |
| --- | --- |
| None yet (first open) | Fetched now, within 20 seconds, then the query runs. If the fetch fails the call throws `GraphNotSynced` with `status` 503 and the cause. It never returns an empty or unfiltered page |
| Under 10 minutes old | Nothing. No request |
| Older | Answered at once from the stored set. A refresh runs behind the answer, kept alive by `waitUntil` if you pass it. If it fails, the stored set stays |

Concurrent reads of the same actor share one sync, also across processes, and a failed attempt is not repeated for 30 seconds.

`viewer` is your statement that this request is authenticated as that DID. `networkOf` is only input: without `viewer`, or with a different one (Carol looking at Alice's network), the query uses what is stored and throws `GraphNotSynced` (`status` 400) if that is not complete. So a public handler that passes a `networkOf` from the URL and no `viewer` cannot be made to fetch anything.

Over HTTP the same happens for a caller that proves who it is. Opt in by protecting the sync method with service auth:

```ts
serviceAuth: { audience: "did:web:api.example.com#contrail", methods: ["syncGraph"] },
```

`listRecords` and pipeline queries stay public. A `networkOf` request may carry a service token bound to `<namespace>.syncGraph`; if its issuer is exactly `networkOf`, the read syncs as in the table and is answered with `cache-control: private, no-store`. A token from another account is accepted but syncs nothing. An invalid token, or one bound to another method, is refused with 401. Without a token the read is anonymous. The typed client attaches the token by itself on `networkOf` reads:

```ts
const contrail = createPublicServiceClient({ endpoint, serviceDid, serviceAudience, scope, protectedMethods })
  .authenticated(pdsClient); // scope must include <namespace>.syncGraph
await contrail.get("com.example.event.listRecords", { params: { networkOf: did } });
```

If the client cannot get a token (the permission was not granted), it sends the read without one. Clients that never pass `networkOf`, and services without the `syncGraph` opt-in, behave as before. The token is bound to `syncGraph` rather than to each read method so that reads need no protection and one permission covers every collection.

### Explicit

```ts
const states = await contrail.syncGraph(session.did);
// [{ graph: "follow", status: "synced", syncedAt: 1766700000000, subjects: 312 }]
```

Use it to prewarm on sign-in, to force a refresh right after your app writes a follow (`{ maxAgeMs: 0 }`), or when you read through `graphSource`, which never syncs. With service auth as above it is also `POST <namespace>.syncGraph` (body `{ graphs?: string[] }`), always for the token's issuer.

`syncGraph(actor, { graphs?, maxAgeMs?, timeoutMs? }, db?)` reads the actor's public relationship records from their PDS, every page, and replaces the stored set of each graph in one transaction.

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
- Two syncs of the same actor and graph do not overlap; the second reports `sync already running`.

`contrail.graphStatus(actor)` returns the stored state without any request.

A graph is as fresh as its last sync: a follow made a minute ago appears after the next one.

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

For the verified owner of the network, a first sync that fails is `GraphNotSynced` with status 503: retry later.

Anonymous reads, and reads of someone else's network, never fetch a graph and never write. Such a caller can pass any DID as `networkOf`, but only gets an answer for actors that have been synced. Follows are public data, and `networkOf` is a filter, **not authorization**: it does not prove who is asking and must not gate access to anything. Do not put personalized responses in a shared cache.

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
