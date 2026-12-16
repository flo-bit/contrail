---
"@atmo-dev/contrail": patch
---

Profile hydration now re-resolves a stored identity that is more than a day old, so a handle change reaches readers even when the account writes nothing that is indexed. Up to 10 stale identities are refreshed per read, in parallel, each with a 2-second timeout; the rest keep their stored handle until a later read. Any re-resolution that brings back no handle (a failed lookup, or an answer without one) is now retried after an hour instead of settling for a day, also in the ingest refresh and `resolveIdentity`. Concurrent reads of one database share one lookup per identity, and after a `did:plc` lookup times out the process answers from stored handles for a minute; the timeout also holds for a `networkOverrides.resolver` that ignores its abort signal. `indexedOnly` reads are unchanged.

A re-resolution is saved only if the stored identity has not changed since it was read, so a slow lookup cannot overwrite a handle update or identity event that arrived meanwhile. When an identity is next due is kept in a new nullable `refresh_at` column on `identities`, so a retry or mark never changes `resolved_at`, which the `excludeRepos.pds` decision compares with `repo_hosts`; a lookup that brings back nothing keeps `resolved_at` as it was. Existing databases get the column on their next start, through one full schema pass.
