---
"@atmo-dev/contrail-spaces": patch
---

Reduce D1 round trips on a fresh Worker by checking SQLite's schema once and running only unmatched `CREATE` statements. Existing databases need no manual migration.
