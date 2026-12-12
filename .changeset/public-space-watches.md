---
"@atmo-dev/contrail-spaces": minor
---

Add opt-in durable `follow`, `unfollow` and `getPublicSnapshot` to the embedded Spaces runtime. Scheduled passes verify anonymous public access and complete writer checkpoints before publishing a bounded local snapshot. Initialization adds a table and index; no existing Space is automatically followed. Update typed runtime mocks to include the new methods.
