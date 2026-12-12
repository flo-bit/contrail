---
"@atmo-dev/contrail-spaces": minor
---

Add opt-in durable `follow`, `unfollow` and `getPublicSnapshot` to the embedded Spaces runtime. Scheduled passes verify anonymous public access and complete writer checkpoints before publishing a bounded local snapshot. Initialization adds two tables and an index; no existing Space is automatically followed. Anonymous reads now require a matching verified policy CID in the authority's repo checkpoint. Reauthorize existing direct anonymous grants and allow STAR recovery for older checkpoints. Update typed runtime mocks to include the new methods.
