---
"@atmo-dev/contrail-spaces": patch
---

Expose `worker.storageReady(db)` so storage extensions can check the existing layout validation for the exact database binding without starting initialization or issuing additional queries.
