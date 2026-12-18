---
"@atmo-dev/contrail-spaces": minor
"@atmo-dev/contrail-groups": minor
---

Use a new empty isolated projection (writer format v4) and matching builds. Preserve the previous database and compatible Worker for rollback, including denial, pending-write and recovery evidence. Do not copy access grants or replay writes.

Spaces drops managed policies and manager endpoints, the invitation entry, subscriptions, durable public follows and snapshots, optional writer completeness mode, and repeated renewal attempts. Configure `notificationEndpoint` instead of service discovery for PDS callbacks. Direct anonymous grants, single-account renewal, verified writer sync and `prepareRecord` remain. Snapshot lists now accept `filterIn` by exact URI or an indexed field.

Groups stops recording visits and renewing credentials with other people's sessions. Use the active visitor for recovery. Replace `roles()` and `takedowns()` with the authorized view and `takedowns: true` on `read()`. There is no `ownTypes` exemption. Use `changed` with the active writer's delegation when accepted content needs cold read-back.
