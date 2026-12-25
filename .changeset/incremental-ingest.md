---
"@atmo-dev/contrail": minor
---

Scheduled ingestion catches up faster and keeps its progress when a run fails.

- A run takes up to 2,000 records by default instead of 250. The other limits are unchanged: 4 MiB of record JSON, 25 seconds of reading, 500 account events, 20 known-account lookups. A `maxCandidates` you set is kept.
- What a run read is saved in parts of 50 records. Each part is one transaction that also saves the position it reaches. Before, only the last transaction of a run saved the position, and a failure before it made the next run read everything again. Now the next run reads on after the last part that was saved. A transaction that fails rolls back its own part only.
- Saving stops 15 seconds after the drain window (`maxDrainMs`). The rest is read again in the next run. The first part of a run is always saved.
- The cycle summary has a new `candidates_deferred`, and `stop_reason` is `"save-time"` when saving ran out of time. `ingestEvents()` also returns the parts as `chunks`.

A full default run makes about six times the database calls of before: about 190 instead of 30, with two collections and one relation count. Set `maxCandidates: 250` to keep the old size. No schema change.
