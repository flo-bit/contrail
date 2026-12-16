---
"@atmo-dev/contrail": patch
---

Profile hydration now re-resolves a stored identity that is more than a day old, so a handle change reaches readers even when the account writes nothing that is indexed. Up to 10 stale identities are refreshed per read, in parallel, each with a 2-second timeout; the rest keep their stored handle until a later read. A lookup that fails, returns no handle or returns `handle.invalid` is retried after an hour instead of a day. Concurrent reads share one lookup per identity, and after a timeout the process answers from stored handles for a minute. `indexedOnly` reads are unchanged.
