---
"@atmo-dev/contrail-spaces": minor
---

`getSpaceBlob` no longer takes a citation from a copy that is being rewritten: if a rewrite of the Space began after the access check, or the writer's checkpoint is incomplete, no host is asked, and after the fetch a person is authorized again as for a batch of records (a read without a person needs the same public edition and no rewrite). A `checkLeases` type's `localAccess` yes is not used once the lease it was told of has expired. No call changes.

The README now states what a record deletion leaves behind (a tombstone with the record's URI, writer DID and prior CID, for as long as that writer is in that Space generation) and puts the 0.6.x storage layout refusal ahead of the older additive-upgrade notes.
