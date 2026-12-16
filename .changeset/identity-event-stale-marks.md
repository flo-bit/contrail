---
"@atmo-dev/contrail": patch
---

A Jetstream `#identity` event that names no handle, which is what Jetstream normally sends, now marks the account's stored identity stale instead of being ignored, so the next read re-resolves it. Accounts with no stored identity are unaffected. The scheduled drain marks up to 5,000 accounts per cycle, apart from the `maxIdentityUpdates` cap for events that do name a handle, and its cycle summary reports `retained_identity_stale_marks` and `identity_stale_marks_omitted`.
