---
"@atmo-dev/contrail": minor
---

Add opt-in `graphs`: filter `listRecords` and pipeline queries to records by accounts a DID follows, with `networkOf=<did>` and a repeatable `graph=<alias>`. Membership is fetched per actor with `contrail.syncGraph(did)` (or the service-auth `syncGraph` procedure) and stored locally; reads never fetch, and an unsynced actor is an error instead of an empty page. `graphSource` exposes the same membership to custom SQL. Nothing changes with `graphs` unset.
