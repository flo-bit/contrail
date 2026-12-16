---
"@atmo-dev/contrail": patch
---

A Jetstream `#identity` event that names no handle, which is what Jetstream normally sends, now marks the account's stored identity for re-resolution instead of being ignored. The mark takes effect 10 minutes after contrail sees the event, also for an identity that was already due, so the resolver has caught up with the change; the next read after that re-resolves the identity. Accounts with no stored identity are unaffected. The scheduled drain marks up to 5,000 accounts per cycle, apart from the `maxIdentityUpdates` cap for events that do name a handle, and its cycle summary reports `retained_identity_stale_marks` and `identity_stale_marks_omitted`. The persistent consumer flushes marks on its timer.
