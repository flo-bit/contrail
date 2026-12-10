---
"@atmo-dev/contrail-spaces": patch
---

Reading one's own write back is cheaper. DID documents are kept across `integrated()` calls of one `createSpacesWorker` (five minutes, at most 1024), so a runtime per request no longer resolves the same DIDs again. `syncSpace({ repo, wait: true })` for a writer already synced here reads only that writer's repo, with the usual MAC, LtHash and Lexicon checks, and skips the authority's writer listing and policy read; the rest of the Space follows on its schedule.
