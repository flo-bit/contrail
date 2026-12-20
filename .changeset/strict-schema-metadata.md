---
"@atmo-dev/contrail": patch
---

Fail initialization when schema metadata cannot be read instead of rebuilding full-text search indexes. A fresh database still initializes normally, and the next successful read can reuse an existing schema.
