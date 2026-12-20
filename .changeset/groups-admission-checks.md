---
"@atmo-dev/contrail-groups": minor
---

Expose `ready()`, distinguish application vetoes with `gateRejected`, and recheck a successful snapshot with `index.recheck(snapshot)` on the same runtime. A concealed `SpaceNotFound` during delegation minting now reports `unavailable` with `delegation: 'concealed'` instead of `reauthorize`. Handle this before any generic outage fallback. Revisions now change on replacement grants and readmission. Host pin hooks require validated storage: use Spaces 0.9.1 or later for standalone Spaces initialization, or call Groups `ready()` first.
