---
"@atmo-dev/contrail": minor
---

Scheduled ingestion catches up faster, keeps its progress when a run fails, and bounds the work it does for new authors.

- A run reads up to 2,000 records by default instead of 250. The other limits are unchanged: 4 MiB of record JSON, 25 seconds of reading, 500 account events, 20 known-account lookups.
- What a run read is saved in parts of 50 records. Each part is one transaction that also saves the position it reaches. Before, only the last transaction of a run saved the position, and a failure before it made the next run read everything again. Now the next run reads on after the last part that was saved. A transaction that fails rolls back its own part only.
- Identity lookups and the Constellation backfill run for each part right after it is saved, no longer for the whole run at its end. A run saves no further part once it has followed up on 250 authors, or once a part as long as the last would end more than 15 seconds after the drain window (`maxDrainMs`). The first part is always saved. The rest is read again in the next run.
- One identity lookup is cut off after 5 seconds, and none starts after that deadline. Nothing is saved for such an author, so the next record or profile read looks again.
- The cycle summary has new `candidates_deferred`, `identity_lookups` and `identity_lookups_skipped`. `stop_reason` is `"save-time"` or `"follow-up"` when saving stopped early. `ingestEvents()` also returns the parts as `chunks`.

What this means for a limit you set: `maxCandidates` is still never exceeded. A run can now save fewer records than it allows. With 2,000 and records by more than 250 new authors, a run saves about 250, where it saved 2,000 before and then looked up 2,000 authors in one go.

Calls, measured on a local database with two collections and one relation count: a full run of 2,000 records by known authors makes about 190 calls to D1, against 30 for the 250 of before. Every author that is looked up adds one call to D1 and at least one request to the resolver, with feeds also one to Constellation. With 250 new authors that is about 275 calls to D1 and 250 requests, as a run of 250 cost before. Set `maxCandidates: 250` to keep the old size. No schema change.
