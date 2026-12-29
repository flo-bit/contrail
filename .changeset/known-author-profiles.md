---
"@atmo-dev/contrail": minor
---

Use `contrail backfill --alluvium --profiles` before production cutover or `contrail backfill --only profiles` on an existing index. Both live writers now checkpoint relevant identity changes, invalidate migrated PDS locations and queue missing author profiles or handle resolution. Record responses hydrate profiles from the index without refreshing day-old handles. Explicit profile lookup still reads through misses.
