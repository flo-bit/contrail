---
"@atmo-dev/contrail": minor
---

Scheduled ingestion has no record limit and no options any more. A run reads, saves and reads on while there is a backlog, starts no work after one fixed deadline, and keeps its progress when it fails.

- **One deadline, 50 seconds.** A run reads during the first 25, starts no batch after 40, and uses the rest for identity lookups and follower backfill. The deadline is when a run stops starting work: the first batch, a transaction or a prune that is under way finishes, so a run can end later. There is no budget of requests, records or authors.
- **Fixed reads.** A read holds up to 2,000 records or 4 MiB, is saved and released, and if it was full the run opens a new connection at the saved position and reads again. 20,000 records by known authors are stored in one run, where a run stored 250 before.
- **Batches with a position.** What a read brought is saved in batches of up to 50 records. Each is one transaction that also saves the handle changes and account events up to there and the position it reaches. Before, only the last transaction of a run saved the position, and a failure before it made the next run read everything again.
- **Authors are known with their record.** The batch saves an identity row for each author that has none. Handle and PDS are looked up after the run has saved, four at a time, or by the author's next record or the first profile read. A slow or failing resolver no longer holds records back.
- **Follower backfill is handed off.** With feeds, the batch that makes an actor known saves a marker for it in `_contrail_meta`. The Constellation requests run after the run has saved. The page an actor reached is saved after every page, so one that is cut off goes on there; one whose request fails is asked again later, with a wait that doubles up to half an hour, and is not given up. A marker whose actor is excluded or not known here any more by then is removed without a request. Before, a failed backfill was never repeated.
- **A further read only when more is known to wait.** Not after a read that ended because the connection closed or the time to read was over, not when something was left unsaved, when the position did not move, or after only events without a `witnessedAt` with several services. A further read ends two seconds after its last new event.
- **Handle changes** are saved in the transaction of their batch. An account event of an actor whose first record follows later in the same read is stored, so that record is hidden if the account is inactive.
- **Cycle summary:** new `deadline_ms`, `reads`, `candidates_deferred`, `identity_lookups`, `identity_lookups_skipped`, `follower_backfills_completed`, `follower_backfills_deferred` and `follower_backfills_retired`. `stop_reason` can be `"save-time"` or `"caught-up"`. The `max_` fields show the fixed bounds of a read. `identity_update_failures` is gone. `ingestEvents()` is one read and returns its batches as `chunks`.

What to change when you upgrade:

- **Remove the options.** `scheduledIngest` of `createWorker`, and the options of `contrail.ingest()` and `runIngestCycle()` (`maxDrainMs`, `timeoutMs`, `maxCandidates`, `maxSerializedBytes`, `maxAccountUpdates`, `maxActorLookups`, `maxIdentityUpdates`) still compile and have no effect. A `Contrail` instance that gets any logs one warning that names them.
- A run with `maxCandidates` set is no longer limited to that many records.
- A run reads for up to 25 seconds and starts work for up to 50, whatever `maxDrainMs` was. If it shares an invocation with other work, check that this fits.
- A run makes as many database calls and requests as its time allows. One that reaches a limit of the platform fails there and keeps what it saved; the next run goes on after it.
- An author can be stored for a while without a handle.

No schema change. `contrail dev --ingest-timeout` still sets the time a cycle reads.
