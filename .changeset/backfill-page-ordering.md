---
"@atmo-dev/contrail": patch
---

PDS backfill no longer brings back a record that was deleted, or reverts one that was updated, while its `listRecords` response was in flight. A page is now ordered by when it was requested, and it leaves alone any commit received since then.
