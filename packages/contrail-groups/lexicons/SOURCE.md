# Where these lexicons come from

Copied unchanged from `bluesky-social/group-host`, tag **`v0.14.0`**
(commit `71a4abbfae8de45af217a2c23f1abb6a46a0fbc5`), folder `lexicons/org/atgrp`.

- Everything directly under `org/atgrp/` and `org/atgrp/mod/` is the Atmosphere Groups spec
  as that host release ships it. It is slightly ahead of the copy in the
  `atmospheregroups-spec` repository (for example `role.bot`, and `getJoinRequest` /
  `getActorInvites` / `declineInvite` in `authParticipate`).
- `org/atgrp/internal/` holds only the host's own methods this package calls or documents
  (`getViewer`, `redeemInviteCode`, `createGroup`, `getActorGroups`, `getJoinRequest`, `getActorInvites`, `declineInvite`, `getGroup`,
  `listMembers`, `listInvites`, `listSpaceRecords`, `getSpaceBlob`) and their `defs`. They are not part of the spec and may change
  between host releases.

`tests/lexicons.test.ts` checks the package's constants, limits and parsers against these
files. To move to a newer host release, replace the files, update this note, and run the tests.
Nothing here is published by this package.

`com/atproto/` holds the five upstream lexicons the index validates synced records against
(`space/policy`, the three baseline policies it refers to, and `label/record`), copied unchanged
from the same host release, folder `lexicons/upstream/com/atproto`.
