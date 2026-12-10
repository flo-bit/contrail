---
"@atmo-dev/contrail-spaces": minor
---

A memberspace Space type that states `publishMembers` in its `policy` now refuses a Space whose published policy differs (`PolicyMismatch`): at connection before it is watched, and at a later reconciliation by pausing it. Types that leave it out accept either value, as before.
