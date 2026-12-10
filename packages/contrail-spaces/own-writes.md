# Showing one's own write before a sync: not built

Asked: a `recordOwnWrite({ userDid, space, uri, cid, record, op })` that puts a member's
just-written record into the projection at once, marked unverified, until the next sync of that
writer replaces or removes it. This note says why the package does not do it and what it does
instead.

## Why not

- **Nothing verifies it.** The projection holds only what a writer's host served under a MAC
  and whose whole repo matches its LtHash. The `cid` an app passes is not the server's answer:
  the app computes or forwards both the record and the CID, and the package cannot tell them
  apart from a record never written. "The server confirmed it" is the app's claim, not
  something this package can check.
- **Every reader, or the writer only?**
  - Every reader: a member (or a bug in the app) puts records into other people's view that
    their server never stored, with the Space's name on them. That breaks "a verified
    projection".
  - The writer only: the projection is one copy per Space and generation, keyed by writer
    (partition), not by viewer. Serving a record to one person needs a separate per-viewer
    overlay, and every read path would have to merge it: `listSpaceRecords`,
    `getSpaceRecord`, counts, references, search, `getSpaceBlob`'s "a projected record cites
    this CID" check. Each is a place where an unverified value could reach someone else or
    make a blob servable. AGENTS.md keeps counts, references and cache keys of the isolated
    projection apart from anything else for this reason.
- **Delete and invalid records.** A delete would hide a verified record on the app's word
  until the next sync; an invalid record would need its own tombstone path beside the one
  verified updates use.
- **Removal is not guaranteed in time.** "The next sync replaces it" happens only when
  someone syncs that writer. A write that never happened would stay visible to its writer until
  then, and the app has no signal that it was wrong.

The app can already do the same for the writer alone, without the package: show the record it
just wrote from its own response (an optimistic entry on the page), and let the next read come
from the projection.

## What the package does instead

The measured cost (1.0 to 1.6 s per `syncSpace({ repo, wait: true })`) was mostly not the
writer's repo:

| Step                                  | Before                  | Now                         |
| ------------------------------------- | ----------------------- | --------------------------- |
| DID documents (plc.directory)         | 2 lookups every call    | kept across `integrated()`  |
| Authority's published policy          | `getRecord` every call  | not read on this path       |
| `listWriters`                         | 2 pages every call      | not read on this path       |
| Writer's `listRepoOps` (MAC, LtHash)  | 1                       | 1                           |

`syncSpace({ repo, wait: true })` syncs that writer alone when `repo` is the caller's own or the
Space owner's (or the caller is the owner) and the writer is already synced here. It uses the
same verification as any sync and does not move the Space checkpoint.

It is **not** what an authority-sent `#repoWrite` notification is. The authority sends
`#repoWrite` only for a current writer; the fast path does not ask whether the writer is still in
the Space. That is why it is limited to the caller's own repo and the owner's: a reader cannot use
it to pull in records of a writer who was removed. What remains: a member removed elsewhere,
whose read grant has not lapsed yet, can bring their own repo current in the shared projection
(other readers see it) until the grant lapses or the next full pass applies `#repoRemoved`. That
needs their own host to have taken a write into a Space they no longer belong to; a host that
enforces membership does not. An app that removes the member itself closes it at once with
`revokeAccess` and a full `syncSpace` (below).

Policy changes and removals are applied by the next full pass, on the Space's schedule. Any other
writer, a writer not synced yet, a busy writer (after a short wait) or a Space-level failure
takes the full pass within the same 25-second budget, as before.

What the app should do:

- Keep calling `syncSpace({ userDid, space, repo: userDid, wait: true })` after the person's
  server answered the write.
- `wait: false` queues a full pass. For a cheap background read-back (an optimistic page), call
  `syncSpace({ ..., repo, wait: true })` inside `waitUntil` instead.
- After changing a Space's policy or removing a member, call `syncSpace({ userDid, space,
  wait: true })` without `repo` (and `revokeAccess` for the person removed) to apply it now.
