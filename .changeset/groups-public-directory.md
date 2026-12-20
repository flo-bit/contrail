---
"@atmo-dev/contrail-groups": minor
---

Add a public group directory. `index.refreshPublic()` reads the public profile of groups an application already knows of (name, description, avatar reference, website, join policy) by an anonymous read of each meta Space, at most `limit` per call; a group that is not verifiably public, is at a host the index does not approve, or has a `!hide` or `!takedown` label on its account, profile or config in its meta Space leaves the list. `index.listPublic()` lists and searches them in one query. Use `index.unlistPublic({ group })` when the group's declaration disappears or is moderated. It is off unless `createGroupsIndex({ directory: true })`; a group whose read fails waits before it is asked again. Profiles are kept in a new `groups_directory` table of the private database, created on first use; `directoryMaxAgeMs` (default and maximum one day) is how long a profile may be listed.
