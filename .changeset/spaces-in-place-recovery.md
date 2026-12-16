---
"@atmo-dev/contrail-spaces": minor
---

One stored copy per record, recovered in place. Staged writer generations and the visible-partition join on every read are gone. A full recovery is verified completely first, then writes only what differs from the stored copy: in one transaction with its checkpoint when that is at most `recoveryBatchSize` writes and removals, otherwise in bounded chunks. While a chunked recovery is unfinished the writer has no checkpoint revision, every read of that Space fails with `Unavailable` (`Forbidden` for a person without a grant), `localAccess` is not asked and is not shown the Space, and the next sync recovers in full, never incrementally.

**Storage layout change.** A database written by an earlier version is not converted: initialization throws `SpacesStorageLayoutError` before creating or changing anything. Bind a new, empty database and authorize the Spaces again. To roll back, deploy the previous version against the previous database.
