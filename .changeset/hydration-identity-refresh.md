---
"@atmo-dev/contrail": patch
---

Profile hydration now re-resolves a stored identity that is more than a day old, so a handle change reaches readers even when the account writes nothing that is indexed. Up to 10 stale identities are refreshed per read, in parallel, each with a 2-second timeout that also holds for a `networkOverrides.resolver` that ignores its abort signal; the rest keep their stored handle until a later read. A lookup that times out is saved like a failed one, so it is tried again a day later. Concurrent reads of one database share one lookup per identity, and after a `did:plc` lookup times out the process answers from stored handles for a minute. `indexedOnly` reads are unchanged.
