---
"@atmo-dev/contrail-spaces": minor
---

A Space type can set its own `accessLeaseMs` (`spaceTypes[type].accessLeaseMs`). It takes the place of the application's `accessLeaseMs` for Spaces of that type: how long a read grant lasts after the authority accepted a person, and how long a followed public snapshot may be served. Unset by default; nothing changes for existing applications.
