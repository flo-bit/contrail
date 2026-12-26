---
"@atmo-dev/contrail": minor
---

Add opt-in `graphs`: filter `listRecords` and pipeline queries to records by accounts a DID follows, with `networkOf=<did>` and a repeatable `graph=<alias>`. Membership is fetched per actor and stored locally: automatically for a verified viewer's own network (`contrail.query(..., { networkOf, viewer })`, or the typed client, which calls the service-auth `syncGraph` procedure before its own `networkOf` reads), or explicitly with `contrail.syncGraph(did)`. Anonymous reads never fetch, and an unsynced actor is an error instead of an empty page. `graphSource` exposes the same membership to custom SQL. Nothing changes with `graphs` unset.
