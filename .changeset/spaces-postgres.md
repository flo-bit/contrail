---
"@atmo-dev/contrail-spaces": minor
---

Run on PostgreSQL. Checkpoint hashes are `BYTEA` there, the revocation counter is `BIGINT`, and table and count-column names with capitals are matched as PostgreSQL folds them; the Space projection key joins the URI and generation with `#` instead of a NUL, which PostgreSQL text cannot hold; and initializers starting at once on one schema no longer fail on a duplicate catalog key. SQLite and D1 table definitions are unchanged, but stored projection rows and credentials are keyed by the new projection key: recreate existing databases. Webhook tokens are derived from that key too: a PDS registration made before keeps the old token, and its notifications are refused until the Space registers again (its next authorization does).
