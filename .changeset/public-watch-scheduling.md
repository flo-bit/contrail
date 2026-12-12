---
"@atmo-dev/contrail-spaces": minor
---

Set `scheduledReconcileMode: 'public-only'` on `createSpacesWorker` to run scheduled public watches without starting ordinary reconciliations. The default remains `'mixed'`.
