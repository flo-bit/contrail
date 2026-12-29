---
"@atmo-dev/contrail": patch
---

Use `WITHOUT ROWID` for new SQLite and D1 `graph_edges` tables to reduce writes when storing follows. Existing tables and PostgreSQL are unchanged. No migration or backfill is required.
