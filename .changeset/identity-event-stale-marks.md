---
"@atmo-dev/contrail": patch
---

A Jetstream `#identity` event that names no handle, which is what Jetstream normally sends, now marks the account's stored identity for re-resolution instead of being ignored. The mark takes effect 10 minutes after contrail sees the event, also for an identity that was already due, so the resolver has caught up with the change; the next read after that re-resolves the identity. A mark sets only the identity's `refresh_at`, never `resolved_at`. Accounts with no stored identity are unaffected. The scheduled drain marks up to 5,000 accounts per cycle, apart from the `maxIdentityUpdates` cap for events that do name a handle (in a long backlog most of those may be accounts with no stored identity, and accounts past the cap are re-resolved on the daily schedule), and its cycle summary reports `retained_identity_stale_marks` and `identity_stale_marks_omitted`. The persistent consumer flushes marks on its timer.
