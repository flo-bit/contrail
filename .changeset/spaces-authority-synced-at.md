---
"@atmo-dev/contrail-spaces": minor
---

`getSpaceState()` also returns `authoritySyncedAt`: when the authority's own repo in the Space was last known read to the end. It moves only at the end of a pass that read the writer listing to its end with nothing left unfinished and no failure pending for that repo (as of the pass's start), or on an authorization that found nothing written since. `lastSyncedAt` keeps its meaning (a pass ended, finished or not). One small table is added (`spaces_authority_sync`, `CREATE IF NOT EXISTS`); nothing else changes for existing applications.
