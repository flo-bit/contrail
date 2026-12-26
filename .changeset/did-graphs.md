---
"@atmo-dev/contrail": minor
---

**Breaking:** remove precomputed feeds, `getFeed`, fan-out, pruning, reverse follower backfill and automatic follow collection setup. Remove `feeds`, `constellation` and the `getFeed` grant. Existing tables are not dropped. Declare any indexed follow collection explicitly.

For records by followed authors, enable `graphs`, sync the signed-in DID with `contrail.syncGraph` or protected `POST syncGraph`, then use `networkOf` and optional repeatable `graph` aliases on lists and pipeline queries. Reads only use local snapshots. `graphSource` supports custom SQL. Regenerate Lexicons and client types, grant the new scope and start pagination over. Results reflect indexed history, not the old capped timelines. See `docs/advanced/graphs.md`.
