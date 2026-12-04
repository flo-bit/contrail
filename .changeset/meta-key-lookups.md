---
"@atmo-dev/contrail": patch
---

Read the `_contrail_meta` keys of a warm `init` with one primary-key lookup per key (scalar subqueries of a single row) instead of `key IN (…)`. The table also holds a row per cached profile miss, and with planner statistics from when it was small SQLite answered the IN list by scanning all of it: 600 rows read per `init` on a production D1 database, 5 million a day. No schema change.
