---
"@atmo-dev/contrail-groups": patch
---

An anonymous `open()` of a group's meta Space asks the database four fewer queries when the host has to be asked. The sign-off that clears the application's own writes runs only when a write is pending, not after every authorization.
