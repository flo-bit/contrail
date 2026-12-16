---
"@atmo-dev/contrail-spaces": minor
---

Two options, both off by default, for applications that sync an authority's own access records (such as `@atmo-dev/contrail-groups` for group hosts).

`localAccess` lets the application serve an authority-decided Space to a person who holds no live read grant, from what it already knows. It is asked only for a Space whose published policy the type's `authority` hook accepted, only for reads, and never for a read without a person. A yes is used only if every Space the hook read from through `context.stored` is still the copy that was loaded (same generation, no rewrite begun since): one more statement per decision.

`renewCredentialAttempts` lets one credential renewal try more than one sponsor: a sponsor the authority refuses loses their read grant for the Space, and `renewCredential` is called again with the refused DIDs in `refused`.
