---
"@atmo-dev/contrail-spaces": minor
---

A memberspace Space type that states `publishMembers` in its `policy` now refuses a Space whose published policy differs (`PolicyMismatch`, which pauses it). Types that leave it out accept either value, as before.
