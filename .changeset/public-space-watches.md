---
"@atmo-dev/contrail-spaces": minor
---

Add opt-in durable `follow`, `unfollow` and `getPublicSnapshot` to the embedded Spaces runtime. Scheduled passes verify anonymous public access and complete writer checkpoints before publishing a bounded local snapshot. Initialization adds four tables and an index; no existing Space is automatically followed. Anonymous reads now require a matching verified policy CID in the authority's repo checkpoint. Reauthorize direct anonymous reads after upgrade or any writer change and allow STAR recovery for older checkpoints. Direct anonymous reauthorization publishes an expiry only after verifying the complete writer set, and uses waitUntil rather than queueing grant approval when wait is omitted. Update typed runtime mocks to include the new methods.
