---
"@atmo-dev/contrail-spaces": minor
---

Add `verifyWriters` to `authorizeSpace`. Authenticated callers using `wait: true` can require `writersVerified === true` before reading. An incomplete reconciliation returns `false` even if an earlier pass succeeded. Other calls keep their existing response shape.
