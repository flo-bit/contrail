# @atmo-dev/contrail-groups

## 0.1.0

### Minor Changes

- cf25f60: New package: Atmosphere Groups (`org.atgrp`) on Contrail Spaces. A group is read from the local index; its host is asked only to sync and to write.

  `@atmo-dev/contrail-groups/client` is the write side of `@atmo-dev/groups` 0.6.0 (actions, sign-in scopes, Space addresses, record parsers, host lookup) with no index and no database.

  `@atmo-dev/contrail-groups` adds, on top of `@atmo-dev/contrail-spaces`: local views of a group (info, roster, a person's standing and actions, takedowns) by the group host's own rules; read access computed from the synced roster and each Space's policy after one exchange at the host proves a person; a roster freshness window (default 5 minutes); a `renewCredential` helper that picks a sponsor per Space; and warm limits for background sync.

  `groups.read` returns what one release to one person needs (standing, both policies, bounded pages with the group's takedowns applied) in three or four database calls, decided by the same rule as `open` before reading and again before returning. `createGroupsIndex({ ownTypes })` names Space types the application reads as the group behind its own gate; `read` of such a type throws without a `gate`. On the SQLite adapter `read` needs `@atmo-dev/contrail` 0.42.0 and is `unsupported` before it.
