---
"@atmo-dev/contrail": minor
---

Add `resolveProfiles(db, config, dids, { indexedOnly: true })`: profiles and handles from what is already indexed, with no network request and no write. A DID the index does not know is left out. Use it to name people found in data that must not shape the public index, such as members of a private space; the default read-through fetches and stores a missing profile.
