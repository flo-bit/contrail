---
"@atmo-dev/contrail-spaces": minor
---

Run Spaces on PostgreSQL with `BYTEA` checkpoint hashes, a `BIGINT` revocation counter and concurrent schema initialization. Space projection keys now join the URI and generation with `#` instead of a NUL, which PostgreSQL text cannot hold. SQLite and D1 table definitions are unchanged, but stored projection rows and credentials are keyed by the new projection key: recreate existing databases. Webhook tokens are derived from that key too: a PDS registration made before keeps the old token, and its notifications are refused until the Space registers again (its next authorization does).
