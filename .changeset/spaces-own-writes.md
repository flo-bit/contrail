---
"@atmo-dev/contrail-spaces": patch
---

Reading one's own write back is cheaper. DID documents are kept across `integrated()` calls of one `createSpacesWorker` (five minutes, at most 1024). Before an answer from a host deletes, pauses, drops a credential or grant, or hides a writer, the DID document is read again, and an account that moved is asked at its new host once. `syncSpace({ repo, wait: true })` for the caller's own repo or the Space owner's, already synced here, reads only that writer's repo, with the usual MAC, LtHash and Lexicon checks, and skips the authority's writer listing and policy read; the rest of the Space follows on its schedule. Call `syncSpace` without `repo` after a policy change or a member removal to apply it at once.
