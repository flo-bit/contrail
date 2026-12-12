---
"@atmo-dev/contrail-spaces": minor
---

Batch exact reads with `getSpaceRecords` and page through matches on one indexed field with `listSpaceRecords({ filterIn: { field, values } })`. Both accept up to 80 strings in one Space and collection. Initialization adds a scoped URI index per isolated collection. Typed runtime mocks need the new method.
