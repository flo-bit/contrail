# Several Jetstream services

By default live ingestion stays on one Jetstream service and waits when it is down. List more than one to let it move:

```ts
jetstreams: [
  "https://jetstream.us-east.bsky.network",
  "https://jetstream.us-west.bsky.network",
],
```

The first entry is used on a new database. Each host name must stand for one instance, not a load balancer. Works for scheduled and persistent ingestion. `runPersistent` with a custom `createSubscription` accepts one service only.

## When it moves

Both must be true:

1. The service has been failing for two minutes, counted from the first failed attempt since the last saved progress. Failing means it refuses, does not answer, closes every connection, or no longer has the saved position. A single failed run of a slow cron is not enough. For a service that is connected but silent, the two minutes start once another service is seen to have events it had a minute to deliver.
2. A candidate has a commit in common and evidence of later activity. During an outage, if the last stamped event was a commit, the search looks for that operation on the candidate. It compares subsequent events with the stamp it actually finds there, not a time projected from an earlier commit. The matched operation itself never counts. A later sibling in the same revision can qualify even if the timestamps tie. The full overlap is still required.

Until then the current service is retried at its exact position. If every service is quiet, nothing moves. Database errors never cause a move. Contrail does not move back when the first service recovers; it leaves the new one only for the same reasons.

Each search gets at most four subscriptions, 10,000 incoming frames in total and three seconds per subscription, within the time left for search. Sequence connections also make an HTTP check and may repeat it on error. Search progress is saved against the exact cursor and namespace. A busy rewind continues by verified sequence, including inside a timestamp tie. A move can take several runs. Use the default 25-second drain: at five seconds or less, handshakes alone may consume the search time, even when normal ingestion works. In simulated runs with a one-minute cron and the default drain, ingestion had moved about 3.5 minutes after a host stopped answering, and about 6.5 minutes after a host kept connections open without sending anything. If a third service also hangs during the search, it can take 20 minutes or more. A long-lived process notices a silent connection only after one to two minutes.

## Traffic and sparse filters

Contrail keeps up to ten sampled commits, newest first. It takes one operation per repository revision and favors different records and ten-second intervals. This helps when another service missed a burst or compacted the newest commit.

With multiple services, if profiles are not indexed, Contrail also requests `app.bsky.actor.profile` for proof when a filter slot is available. This includes `profiles: []`. The extra commits can advance the proof and cursor but are not projected, do not trigger identity resolution, and spend no record candidate, serialized candidate byte or actor lookup budget. They still cost network bandwidth, decoding, checkpoints and drain time. A service sending history slower than the combined stream can still fall behind. Size the drain for that traffic, not just for your collections.

With 99 configured filters the last slot goes to a removed collection needed for verification first, otherwise to profiles. With 100 there is no extra slot. No configured collection is displaced. A removed verification collection can stay on the wire until the connection ends; its records are discarded. At the limit verification can fail instead. If there are no recent shared commits, recovery can require hours of replay or stop at the retention floor.

## What happens to the position

Sequence numbers and clocks belong to one instance. A commit's repository revision is the same everywhere. A move looks for one of the last commits on the other service and reads without a break from 70 seconds before it up to it. It then starts at the first event of that read. The connection whose events are saved must show that event again, with the same number and `witnessedAt`, before anything is stored. The first checkpoint there changes the service, sequence and epoch in one transaction. Writers still on the old service are rolled back.

Events in the overlap are read again. Record revisions make that harmless, but delivery is at least once, not exactly once. A decoder error, subscription error or unrecognized data envelope stops that read, including at the first inclusive frame. A persistent writer can flush the valid prefix, never later frames from the failed read. A permanently malformed event can block progress. Numeric gaps alone are normal on a filtered stream.

With several services, every connection must first show the last event that had a `witnessedAt` again. Events after it are stored, and may be read again next time.

If a scheduled run, or a connection of a long-lived process, ends with only events without a `witnessedAt`, the saved number still moves past what was stored. The next one starts at the same proof, reads over the stored events and goes on after them. This does not count as progress, so another service can take over after two minutes. The part to read again grows until an event has a `witnessedAt`:

- **Scheduled:** every such run logs an error. After two minutes without progress, reading again has to fit into half of `maxDrainMs`; the other half is kept for the other services. At the saved boundary the reader can borrow up to a second of the remaining drain to wait for another packet. A cutoff near the last repeated event is reported as "than can be read again in the time of one run". A long pause and an idle stream cannot always be distinguished. A larger `maxDrainMs` helps then.
- **Long-lived:** there is no such limit. After a minute of new events without a `witnessedAt` the process logs "goes on without a witnessedAt", looks for another service and connects again. If reading the stored events again took more than a minute, it reads new ones for at least as long before that. So the longer the stretch, the later it notices that another service is back. Catching up in this case can need more than twice real-time delivery. If the service drops every connection before the stored events were read again, nothing new is stored until a connection lasts long enough.

With `orderedSource`, the served epoch becomes `<epoch>~<token>` after a move, because positions before and after cannot be compared. Keep your configured epoch unchanged.

## Accounts that were taken down

The replay after a move can bring old account events again, in a different order. An account known to be deactivated or taken down therefore stays hidden until an activation arrives that happened later, by the time it carries from its origin. An activation without such a time, or with the same one, does not show the account again.

When a deactivation lacks a usable origin time, its hold uses the validated witness or local receipt time, keeping a later plausible display time too. An arbitrary future display time cannot extend it. Existing holds are not rewritten.

This errs on the hidden side. If a real reactivation carries no usable time, the account stays hidden until the next one that does. On a service that was never left, the order of the stream decides, as before.

**This rule stays for good after the first move**, not only during the replay. From then on every reactivation needs an origin time later than the last known deactivation. A takedown quarantined after a rollback cannot be lifted automatically, even by a later timestamp.

## When it stops instead

Contrail stays where it is and keeps retrying when no other service qualifies: none of the last commits is found there, its archive does not reach back far enough (about 36 hours), or it sends no `witnessedAt` on the events around those commits. It never skips to the newest events and never starts a backfill by itself.

| Error | Meaning | What to do |
| --- | --- | --- |
| no commit was saved from it yet | Nothing to match another service against, for example on a new database whose first service is down | Wait for the service. On a new, empty database you can list another service first and start over. |
| no witnessed time was saved | Several services are configured, but the saved position cannot be verified | Configure the current service alone until it has saved one |
| has rejected the saved cursor | One service said it does not have the saved position, and there is nothing to verify it with later | The host probably points at another instance. Rebuild. A second service does not help, because it needs a saved `witnessedAt` too. |
| does not continue at cursor, has not reached cursor | The service does not have the event we left at | With one service: if the original instance comes back, ingestion continues. Otherwise add a second service. If a `witnessedAt` and a commit were saved (see the query under Upgrade), ingestion moves by itself, to the other service or to the new instance. Rebuild only if they were not. |
| did not answer in time | The service accepted the connection and sent no answer | Nothing, if it is short. With several services it counts as failing. |

A new database never starts on another service by time alone. That service's clock may differ, and events would be skipped without a trace.

## Limits

- **One service, valid but different number.** If the host points at another instance that already has the saved number on the first connection, at another event, nothing notices and events can be lost. If that instance replays older account events, an account that was taken down can also be shown again. Only several configured services check this on every connection. Once a number was rejected, it is not used again without proof.
- A new database starts at the current time, or at the start of its backfill, minus about 20 seconds, by the clock of its first service. If that clock is further behind, the first events can be missed. This is the same with one service and is not detected.
- Events the old service never delivered before its last saved position are not found again. Events the new service never saw are not found either.
- A clamped timestamp can locate a commit, never prove the overlap. If the full 70-second read cannot be checked, the search can try another commit. It never advances past a gap on trust. A run must be able to connect and reach another stamped event before its limits. If no such step is possible, ingestion can stay blocked. These bounds are not a guarantee of CPU headroom on Workers.
- The stall check deliberately requires later activity both with and without correcting for the difference between clocks at the shared commit. Clock differences and old backlog can delay or prevent a move on a silent stream. Historical search windows hours apart cover delayed delivery, not permission for a fast live clock. A `witnessedAt` over five minutes ahead of local time is unusable, even on a service whose history looked fine.
- The two services may have seen events in a different order. More than 70 seconds of difference around the shared commit can lose events. If the latest operation is absent from the activity window, the search can fall back to estimating later activity from an older shared commit. Different delivery delays can then cause an unnecessary move or delay recovery. A sibling alone does not establish order without the matched operation.
- If the last event was removed from the service's archive, the position counts as lost and ingestion moves although nothing was wrong. This costs a replay and a new epoch. The same happens when a narrower configuration no longer selects the last event, unless it was the newest commit.
- During a replay an older deactivation can hide an active account until the newer activation is read again.
- Handle changes have no revision. A replay can briefly restore an older handle, and of two overlapping runs the slower one can leave its older handle until the next change or refresh.
- While all filters are quiet for more than two minutes, every scheduled run also asks the other services, within its normal drain time.

A short December 2026 sample on the public US east and west services observed live `witnessedAt`, inclusive sequence replay with identical stamps, and timestamp selection by witness time. Stamps tied and the commit sets differed. This was not an outage test, a retention guarantee or a Worker benchmark. Only twelve account event pairs were comparable. Increasing origin times per account remain an assumption: if they go backwards, a real reactivation can stay hidden, or a stale activation can appear newer. Assess that risk before enabling a pool.

## Upgrade and rollback

The upgrade adds nine nullable columns to `cursor` and three columns to `account_state`. Existing positions are kept.

1. Deploy the new version everywhere with your current single service. Older versions do not know about moves and could overwrite a position after one.
2. Let it save a checkpoint that includes a commit, then add the other services. Both values must be set:

   ```sql
   SELECT witnessed_us, anchors FROM cursor WHERE id = 1;
   ```

To return to one service, or to an older version, first look up where ingestion is:

```sql
SELECT value FROM _contrail_meta WHERE key = 'jetstream_v2_service';
SELECT epoch FROM source_position WHERE id = 1;
```

If it never moved, just go back. Otherwise configure that service as the only one. An older version also needs `orderedSource.epoch` set to the epoch shown, including the token. With any other value it refuses to start and changes nothing.

### Re-upgrading after rollback

Stop all old writers. Restore the original base epoch in the new config. Do not mix the versions or let the old version resume after re-upgrade. If an old writer advanced after a move and you cannot establish that it used the pinned service and its matching epoch, rebuild. Do not copy a sequence between services, erase a rejection or set `written_cursor = time_us` to bypass verification.

Without `orderedSource`, only if you have independently confirmed a deliberate rollback to that exact pinned service, mark that number for **verified recovery**, with all writers stopped:

```sql
UPDATE cursor SET written_cursor = -time_us
WHERE id = 1 AND namespace IS NOT NULL AND time_us > 0;
```

This marker also replaces an earlier manual `written_cursor = time_us` confirmation on such a database. It is not a stream cursor. The next checkpoint replaces it. With a matching ordered epoch no manual marker is needed.

An old writer can update an account without replacing its previous origin time. On detecting rollback, before replay, the writer scans `account_state` and quarantines inactive accounts whose sequence is above the last verified number. This errs on the hidden side: a different epoch's high number can also qualify. The writer logs an error and stops automatic reactivation for these accounts, including in the same epoch. The quarantine survives ordinary progress, further deactivations and later service changes. Inspect it with `SELECT did FROM account_state WHERE held = 2`. Rebuild from trustworthy history to restore automatic handling. Never clear the hold using display time or stale metadata. If another re-upgrade already overwrote the rollback marker, the old changes cannot reliably be identified; rebuild rather than assuming this check can repair them retroactively.

Even with one pinned service the new writer first verifies the last real proof, not the number left by the old writer. If that proof expired, after the failure interval it can re-anchor on the pinned service itself. Recovery may scan and sort `record_versions` once to find up to 32 recent stored operations in the rollback source and epoch, caching candidate commits in the search state. This can cost a full table read on D1. Display time only guides discovery. The service must prove a full overlap through a matching revision and echo its starting sequence and stamp. This starts a **new namespace and epoch**, even on the same host. If no usable commits were stored or retained, or proof fails, ingestion stays stopped. Restore the original history or rebuild.
