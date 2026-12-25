---
"@atmo-dev/contrail": minor
---

Scheduled ingestion has no fixed number of records a run any more. A run reads, saves and reads on while there is a backlog, time and requests, and keeps its progress when it fails.

- **No default record limit.** A run read up to 250 records. Now a read holds up to 2,000 records or 4 MiB, is saved, and if it was full the run opens a new connection at the saved position and reads again. With authors that are known, one run stores about 12,000 records.
- **Parts.** What a read brought is saved in parts of 50 records. Each part is one transaction that also saves the handle changes and account events up to there and the position it reaches. Before, only the last transaction of a run saved the position, and a failure before it made the next run read everything again. Now the next run reads on after the last part that was saved.
- **One budget for the whole run**, not renewed for a further read. Time: reading during `maxDrainMs` (25 seconds), saving until 30 seconds after it. Requests: the new `maxRequests`, 800 by default, counts every database call, identity lookup, Constellation request and connection to Jetstream as it is made. Set it to what your plan leaves for ingestion in one invocation. A further part is saved only if one like the last would stay within both. The first part is always saved. The rest is read again in the next run.
- **A limit you set holds for the whole run.** `maxCandidates`, `maxSerializedBytes`, `maxAccountUpdates`, `maxActorLookups` and `maxIdentityUpdates` are never exceeded across the reads of a run, and a run may save less. `maxCandidates: 250` or `2000` gives at most that many a run, as before.
- **A further read only when more is known to wait.** Not after a read that ended because the connection closed or the time to read was over, not when something was left unsaved, when the position did not move, or after only events without a `witnessedAt` with several services. If the source fails a further read, the run ends with what it saved.
- **Authors.** Identity lookups and the Constellation backfill run for each part right after it is saved, lookups four at a time. One lookup is cut off after 5 seconds, none starts after the deadline or without requests left, and after a `did:plc` lookup is cut off the run starts no further one. Nothing is saved for an author that was not looked up, so the next record or profile read looks again.
- **Handle changes** are saved in the transaction of their part instead of in batches of their own before the records. An account event of an actor whose first record follows later in the same read is stored, so that record is hidden if the account is inactive.
- **Cycle summary:** new `reads`, `requests`, `max_requests`, `candidates_deferred`, `identity_lookups` and `identity_lookups_skipped`. `stop_reason` can be `"save-time"` or `"requests"`. `max_candidates` and the other `max_` fields show the limit you set, or `null`. `identity_update_failures` is gone. `ingestEvents()` is one read and returns its parts as `chunks`.

What to check when you upgrade:

- A run can now make up to `maxRequests` requests where the default run made about 30 for its 250 records, and up to about 800 with 250 new authors and feeds. If your plan allows fewer per invocation, or the rest of your invocation needs them, set `maxRequests`.
- A run with `maxCandidates` set stores at most that many, as before, but may store fewer: 250 new authors are within the default requests, 2,000 are not (350 a run, where it stored 2,000 before and then looked up 2,000 authors in one go).
- A run takes up to 55 seconds with the defaults.

No schema change.
