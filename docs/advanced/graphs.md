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

## Sync on sign-in or view entry

Reads never sync. On a trusted server, after `await contrail.init()`, use the DID from the authenticated session, never an arbitrary request parameter:

```ts
const did = session.did;
const states = await contrail.syncGraph(did, {
  waitUntil: (work) => ctx.waitUntil(work), // Worker; omit to await stale refreshes too
});
if (states.some((g) => g.status === "unavailable")) {
  return new Response("Try again later", { status: 503 });
}
const page = await contrail.query("event", { networkOf: did, limit: 20 });
```

A cold sync waits for a complete listing or reports `unavailable`. A stale set remains usable. With a lifetime hook, a stale sync returns `stale` while the refresh runs. Without one it awaits the result. Subsequent pages only need the query. To force a refresh after writing a follow, use `await contrail.syncGraph(did, { maxAgeMs: 0 })` on the server. It waits even with a hook.

For HTTP, protect the procedure in config:

```ts
serviceAuth: { audience: "did:web:api.example.com#contrail", methods: ["syncGraph"] },
```

Regenerate Lexicons and client types. Request the updated `scope` from the service manifest ([service auth](../02-client.md#protected-methods-service-auth)); existing sessions may need a new grant. On an [authenticated client](../02-client.md), make the explicit call before reading:

```ts
const sync = await client.post("com.example.syncGraph", { input: { actor: did } });
if (!sync.ok || sync.data.graphs.some((g) => g.status === "unavailable")) {
  throw new Error("Following list unavailable");
}
const page = await client.get("com.example.event.listRecords", { params: { networkOf: did } });
```

`POST <namespace>.syncGraph` needs a token bound to that exact method. It syncs only the issuer; optional `actor` checks that identity (`ActorMismatch`, 403). The route uses the request's `waitUntil` when available. The POST body accepts at most 32 entries in `graphs`, counting repeats before deduplication, and no freshness overrides. A token on GET is ignored. Without the grant in config there is no sync route.

For multiple graphs, pass the same selection as `graphs: ["bluesky", "watch"]` to sync and server queries, and `graph: ["bluesky", "watch"]` to GET. Omitting aliases uses the same default everywhere. With no unambiguous default you must name them. A hidden owner yields no sync work (`[]`) and empty query results. The trusted server's `graphStatus(did)` inspects stored sync metadata even for hidden owners. It is not a public visibility check.

`syncGraph(actor, { graphs?, maxAgeMs?, timeoutMs?, waitUntil? }, db?)` reads public records from that actor's PDS. Check each graph's status, not just HTTP success:

| Status | Meaning |
| --- | --- |
| `fresh` | Reused a complete set younger than `maxAgeMs` (default 10 minutes) |
| `synced` | Fetched and applied now |
| `stale` | Refresh is running, paused or failed. The last complete set remains usable |
| `unavailable` | No complete set. Retry later; reads fail with `GraphNotSynced` |

Each listing is applied atomically. Failed pages, timeouts (default 30 seconds), overlong or malformed listings leave the previous set and timestamp untouched. Unfollows disappear on success. Duplicate targets count once, including authors whose records haven't been indexed yet. Targets do not become known indexed actors. Resolving the owner may cache the owner's identity.

An active database lease prevents duplicate acquisition. A caller that loses the lease does not wait: it gets `stale` if a complete set exists or `unavailable` during a first sync. Failed attempts, including over-limit listings, pause for 30 seconds by default. Repeated failures can leave a stale set usable indefinitely, including accounts the viewer has since unfollowed. `contrail.graphStatus(actor)` inspects all configured graphs locally.

## Migrating precomputed feeds

Remove `feeds`, `constellation` (even `false`) and the `getFeed` grant. There is no `getFeed` route, auto-added follow collection, timeline bootstrap, reverse lookup, fan-out or pruning. Declare `app.bsky.graph.follow` explicitly under `collections` if you need indexed follow records independently of graphs. Existing records, old tables and pending markers are not deleted; the obsolete caches will not be updated. Do not serve them.

Enable graphs, sync each viewer and switch to `networkOf` on each target collection. Start pagination over. This is not a cache rename: the old per-viewer, per-collection capped history is not migrated. Results can now include older indexed posts, omit unfollowed authors after refresh, and change between pages. No unindexed history is fetched. Storage and write costs fall at the expense of listing relationships and filtering at read time.

## Query

`listRecords` and `pipelineQueries` of every collection read two more parameters:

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

Anonymous reads, and reads of someone else's network, never fetch a graph and never write graph rows. (Other parts of a read are unchanged: `actor` may still resolve a handle and backfill that author, and `profiles` may refresh identities.) Such a caller can pass any DID as `networkOf`, but only gets an answer for actors that have been synced. Follows are public data, and `networkOf` is a filter, **not authorization**: it does not prove who is asking and must not gate access to anything. Do not put personalized responses in a shared cache.

### Pipeline queries

A pipeline query's Lexicon is yours, so Contrail does not rewrite it. With graphs on, the route reads `networkOf` and `graph` whatever the Lexicon says; the names are reserved. To get them in the typed client, declare them:

```json
"networkOf": { "type": "string", "format": "did" },
"graph": { "type": "array", "items": { "type": "string", "knownValues": ["bluesky", "watch"] } }
```

and add `"errors": [{ "name": "InvalidGraphQuery" }, { "name": "GraphNotSynced" }]`. `contrail lexicons generate` fails if a pipeline query declares either name with another shape. Conditions your handler returns are each wrapped in parentheses before the graph filter is added. Raw `queries` handlers are not touched: they see the parameters only if they read them.

## Custom SQL

`graphSource` gives raw SQL the same membership, checked and parameterized. It never syncs: call `syncGraph` first.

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

`conditions` and `params` are always present. It throws `GraphQueryError` (`error`: `InvalidGraphQuery` or `GraphNotSynced`) for the same cases as above. If the actor is hidden by moderation the condition matches nothing, as on the built-in routes; `visibleRecordSql` alone would not know about the actor. Do not negate this condition to find non-members: that would match everyone for a hidden actor.

Build the source per request and use it at once. It is checked against the graph's current `collection` and `subject` when built, and the condition itself only names the alias. For the same reason, when you change what an alias means while old and new code run side by side, use a new alias instead.

The table behind it is `graph_edges (actor, graph, subject)`, primary key in that order, one row per distinct target, where `graph` is the alias. Do not query it without `graphSource`: an actor with no rows may simply not be synced, and rows can belong to an earlier definition of the alias.

## Limits

- **No live updates.** Follows are not streamed. Freshness is the last `syncGraph`.
- **Size.** At most 100 records per PDS request, so 10,000 follows need at least 100 requests plus identity and database work. Budget for your Worker plan’s time and subrequest limits. A listing over `maxRecords` or out of time fails rather than being cut short. A previous complete set stays usable.
- **Per graph.** Each graph is replaced on its own. A sync of two graphs can succeed for one and fail for the other; a read that selects both then needs both.
- **Sync cost.** A fresh `syncGraph` checks visibility and exclusions, then reads each selected graph’s state. A refresh lists all relationships and compares the full set even when nothing changed. It writes sync metadata and only the changed edges. New SQLite/D1 `graph_edges` tables use `WITHOUT ROWID` to avoid writing a separate primary-key index. Existing tables stay as they are; enabling graphs requires no record backfill.
- **Read cost.** `networkOf` adds two small lookups. Depending on filters, indexes and planner statistics, the main query may seek by author and sort matches, or walk a time index until it fills the page. The latter can scan the whole collection for a sparse network. Check `EXPLAIN QUERY PLAN` on SQLite/D1 with representative data, including no matches.
- **Excluded accounts.** An actor that `excludeRepos` keeps out of the index cannot be synced (`InvalidGraphQuery`). Sets stored before the exclusion stay, like records.
- **Public records only.** Private or Spaces-held relationships are not read.
- **Cleanup.** There is no automatic expiry. To erase a stored graph, stop syncs for that owner and alias and delete the matching rows from `graph_edges` and `graph_sync` together in one transaction.
- With graphs off, nothing here exists: no tables, no parameters, no extra queries.
