---
"@atmo-dev/contrail": patch
---

Profile hydration now re-resolves a stored identity that is more than a day old, so a handle change reaches readers even when the account writes nothing that is indexed. Up to 10 stale identities are refreshed per read, in parallel, each with a 3-second timeout; the rest keep their stored handle until a later read. `indexedOnly` reads are unchanged.
