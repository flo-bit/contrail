---
"@atmo-dev/contrail-groups": patch
---

Open a Space with fewer database round trips. `open()` takes a yes from one snapshot read before asking `getAccess`, and writes what the host's yes leaves as one batch.
