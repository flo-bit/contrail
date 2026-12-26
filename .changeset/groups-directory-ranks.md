---
"@atmo-dev/contrail-groups": minor
---

Let an application order the public directory. `index.updatePublicRanks([{ did, rank }])` sets or clears (`rank: null`) a numeric rank per group, up to 500 per call in one database call, and `index.listPublic({ order: 'rank' })` lists the ranked groups first, highest first, then the rest, by name and DID within each, in one query with its own cursor. A rank never lists a group that is not listed anyway. Ranks are kept in a new `groups_directory_rank` table of the private database, created on first use with the directory's; `listPublic()` without `order` is unchanged.
