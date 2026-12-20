---
"@atmo-dev/contrail-spaces": minor
"@atmo-dev/contrail-groups": patch
---

Run Spaces on PostgreSQL with `BYTEA` checkpoint hashes, a `BIGINT` revocation counter and concurrent schema initialization. Space projection keys now join the URI and generation with `#` instead of a NUL, which PostgreSQL text cannot hold. Groups supports Spaces 0.8 and 0.9, but still requires D1 or SQLite for snapshots.

Upgrading Spaces to 0.9 requires a new, empty private database even on D1 and SQLite. Writer format v5 rejects v4 before writes because stored rows and encrypted credentials use the old key. Reauthorize each Space to rebuild its projection and re-register any webhooks. Until then the PDS sends the old token and notifications are refused.
