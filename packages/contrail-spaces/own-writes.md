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

`syncSpace({ repo, wait: true })` for a writer already synced here runs only that writer's sync,
exactly as a `#repoWrite` notification does. It does not move the Space checkpoint, so nothing
the authority lists can be skipped. Policy changes, removals and other writers are picked up by
the next full pass on the Space's schedule, as they already are for notifications. A writer not
yet synced, a busy writer or a Space-level failure takes the full pass, as before.

What the app should do: nothing new. Keep calling `syncSpace({ userDid, space, repo: userDid,
wait: true })` after the person's server answered the write.
