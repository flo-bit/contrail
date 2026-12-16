---
"@atmo-dev/contrail-spaces": minor
---

`snapshot`: one consistent, bounded read of up to four of an authority's own stored Spaces (facts, exact records, pages by exact seek, the caller's own statements) in one database call, for trusted code that decides for other people from those records. A Space type takes part with a `storedInSnapshot` rule. Supported on D1 (its `batch`) and on any database with `readBatch`, which the SQLite adapter has from `@atmo-dev/contrail` 0.42.0: one read transaction on one connection. Everywhere else, including the SQLite adapter of an older core, the call fails with `SnapshotUnsupported` and reads nothing. A grant or credential that ran out while the snapshot was read is reported as absent.
