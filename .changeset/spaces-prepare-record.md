---
"@atmo-dev/contrail-spaces": minor
---

Add `prepareRecord`, an optional synchronous, removal-only per-collection hook that cleans a private record before strict Lexicon validation, so a record whose one field the Lexicon refuses can be kept without that field instead of disappearing. Applied on incremental sync and full recovery; the projection keeps the author's source CID. Without a hook nothing changes.
