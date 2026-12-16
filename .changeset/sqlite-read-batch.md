---
"@atmo-dev/contrail": minor
---

`Database` has an optional `readBatch(statements)`: run read statements in one read transaction and return each one's rows, so all of them see one committed state whatever other connections commit meanwhile. The SQLite adapter (`@atmo-dev/contrail/sqlite`) implements it as one synchronous `BEGIN` ... `COMMIT` on its connection, rolled back on error. `batch` is unchanged (a write transaction that returns run results), D1 needs nothing new, and the PostgreSQL and PGlite adapters do not have it. Existing code and custom `Database` implementations need no change.
