---
"@atmo-dev/contrail": minor
---

Scheduled ingestion has no fixed number of records a run any more. A run reads, saves and reads on while there is a backlog, time and requests, and keeps its progress when it fails.

- **No default record limit.** A run read up to 250 records. Now a read holds up to 2,000 records or 4 MiB, is saved, and if it was full the run opens a new connection at the saved position and reads again. With authors that are known, one run stores about 12,000 records.
- **Parts.** What a read brought is saved in parts of up to 50 records. Each part is one transaction that also saves the handle changes and account events up to there and the position it reaches. Before, only the last transaction of a run saved the position, and a failure before it made the next run read everything again. Now the next run reads on after the last part that was saved.
- **One budget for the whole run**, not renewed for a further read. Time: reading during `maxDrainMs` (25 seconds), saving until 30 seconds after it. Requests: the new `maxRequests`, 800 by default, counts every database call, identity lookup, Constellation request and connection to Jetstream as it is made. Leave headroom below your platform's limit. A further part is saved only if one that takes as long as the last would end in time and the requests cover what it may cost, where every author not looked at yet may be new: 3 requests, with feeds 13, and not less than an author of the last part did cost. When that does not fit, the part is made smaller, down to one record. The first part is always saved in full, whatever it costs. The rest is read again in the next run. `maxRequests` is a target: a batch of statements counts as one call, and the first part, additional Constellation pages or feed pruning can take a run over it.
- **A limit you set holds for the whole run.** `maxCandidates`, `maxSerializedBytes`, `maxAccountUpdates`, `maxActorLookups` and `maxIdentityUpdates` hold across the reads of a run, and a run may save less. `maxSerializedBytes` is a threshold: the record that crosses it is kept, once in each read. `maxAccountUpdates` is also a threshold: repeated events for one actor can count separately, and a batch of pending account updates can take the count past it. `maxCandidates: 250` or `2000` gives at most that many a run, as before.
- **A further read only when more is known to wait.** Not after a read that ended because the connection closed or the time to read was over, not when something was left unsaved, when the position did not move, or after only events without a `witnessedAt` with several services. If the source fails a further read, the run ends with what it saved.
- **Authors.** Identity lookups and the Constellation backfill run for each part right after it is saved, lookups four at a time. One lookup is cut off after 5 seconds, none starts after the deadline or without requests left, and after a `did:plc` lookup is cut off the run starts no further one. Nothing is saved for an author that was not looked up, so the next record or profile read looks again.
- **Handle changes** are saved in the transaction of their part instead of in batches of their own before the records. An account event of an actor whose first record follows later in the same read is stored, so that record is hidden if the account is inactive.
- **Cycle summary:** new `reads`, `requests`, `max_requests`, `candidates_deferred`, `identity_lookups` and `identity_lookups_skipped`. `stop_reason` can be `"save-time"` or `"requests"`. `max_candidates` and the other `max_` fields show the limit you set, or `null`. `identity_update_failures` is gone. `ingestEvents()` is one read and returns its parts as `chunks`.

What to check when you upgrade:

- A run now targets `maxRequests` requests where the default run made about 30 for its 250 records, and up to about 800 with new authors. If your plan allows fewer per invocation, or the rest of your invocation needs them, set `maxRequests`.
- A run with `maxCandidates` set stores at most that many, as before, but may store fewer: 250 new authors are within the default requests, 2,000 are not (about 370 a run, where it stored 2,000 before and then looked up 2,000 authors in one go).
- With feeds, a new actor whose followers are known here costs about 9 requests, so the default covers about 80 such actors a run, and about 230 without followers. Raise `maxRequests` if your plan allows and more arrive.
- A run takes up to 55 seconds with the defaults.

No schema change.
