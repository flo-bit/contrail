# Several Jetstream services

By default live ingestion stays on one Jetstream service and waits when it is down. List more than one to let it move:

```ts
jetstreams: [
  "https://jetstream.us-east.bsky.network",
  "https://jetstream.us-west.bsky.network",
],
```

The first entry is used on a new database. Both scheduled ingestion and the built-in persistent subscription pin the initial timestamp before connecting, even with one service. If several writers start together, the first pin wins. Each starter reads the saved position before dialing, so a failed first batch cannot move the lower bound forward on retry. Each host name must stand for one instance, not a load balancer. Works for scheduled and persistent ingestion. `runPersistent` with a custom `createSubscription` accepts one service only.

## When it moves

Both must be true:

1. The service has been failing for two minutes, counted from the first failed attempt since the last saved progress. Failing means it refuses, does not answer, closes every connection, or no longer has the saved position. A single failed run of a slow cron is not enough. A quiet connection resets the failure interval once it has verified the required starting event and there is no outstanding gap in the proof. A connection that never supplies that event, or only repeats an unhealed gap, preserves the failure interval and any unfinished search. An open socket without new data, including an idle timeout, does not trigger a search. A frozen host can stall indefinitely. Check warnings about missing progress and investigate the host rather than copying a cursor.
2. A candidate has a commit in common and evidence of later activity. During an outage, if the last stamped event was a commit, the search looks for that operation on the candidate. It compares subsequent events with the stamp it actually finds there, not a time projected from an earlier commit. The matched operation itself never counts. A later sibling in the same revision can qualify even if the timestamps tie. The full overlap is still required.

Until then the current service is retried at its exact position. If every service is quiet, nothing moves. Database errors never cause a move. Contrail does not move back when the first service recovers; it leaves the new one only for the same reasons.

Each search gets at most four subscriptions, 10,000 incoming frames in total and three seconds per subscription, within the time left for search. Sequence connections also make an HTTP check and may repeat it on error. Search progress is saved against the exact cursor and namespace. A busy rewind continues by verified sequence, including inside a timestamp tie. A move can take several runs. Handshakes, replay and other failing hosts can use up the available time. There is no upper bound on recovery time.

## Traffic and sparse filters

Contrail keeps up to ten sampled commits, newest first. It takes one operation per repository revision and favors different records and ten-second intervals. This helps when another service missed a burst or compacted the newest commit.

With multiple services, if profiles are not indexed, Contrail also requests `app.bsky.actor.profile` for proof when a filter slot is available. This includes `profiles: []`. The extra commits can advance the proof and cursor but are not projected, do not trigger identity resolution, and spend no record candidate, serialized candidate byte or actor lookup budget. They still cost network bandwidth, decoding, checkpoints and drain time. A service sending history slower than the combined stream can still fall behind. Check throughput with this traffic included.

With 99 configured filters the last slot goes to a removed collection needed for verification first, otherwise to profiles. With 100 there is no extra slot. No configured collection is displaced. A removed verification collection can stay on the wire until the connection ends; its records are discarded. At the limit verification can fail instead. If there are no recent shared commits, recovery can require hours of replay or stop at the retention floor.

## What happens to the position

Sequence numbers and clocks belong to one instance. A commit's repository revision is the same everywhere. A move looks for one of the last commits on the other service and reads without a break from 70 seconds before it up to it. It then starts at the first event of that read. The connection whose events are saved must show that event again, with the same number and `witnessedAt`, before anything is stored. The first checkpoint there changes the service, sequence and epoch in one transaction. Writers still on the old service are rolled back.

Events in the overlap are read again. Record revisions make that harmless, but delivery is at least once, not exactly once. A decoder error, subscription error or unrecognized data envelope stops that read, including at the first inclusive frame. A persistent writer can flush the valid prefix, never later frames from the failed read. A permanently malformed event can block progress. Numeric gaps alone are normal on a filtered stream.

With several services, every connection must first show the last event that had a `witnessedAt` again. Every batch saves both the last event stored and the last event with a witness, including midstream flushes. On reconnect the reader skips already stored events after the proof. A new witness advances the proof and resets the failure clock, even if more unstamped events follow in the same batch.

If a scheduled run, or a connection of a long-lived process, ends with only events without a `witnessedAt`, the saved number still moves past what was stored. The next one starts at the same proof, reads over the stored events and goes on after them. This does not count as progress, so another service can take over after two minutes. The part to read again grows until an event has a `witnessedAt`:

- **Scheduled:** every such run logs an error. Reading stored events again must fit into the fixed read window. If new unstamped data follows the proof, the reader gives the next stamp up to two seconds to cover that prefix before returning it as unproven. Quiet connections without new data get the normal window. A cutoff near the last repeated event is reported as "than can be read again in the time of one run". This treats an interrupted reread as failure, not a long idle period after a completed reread. If a read consumes its entire window, there may be no time left to probe a peer.
- **Long-lived:** there is no such limit. If an idle timeout ends a connection with only new unstamped events, those events count as a source failure, not the timeout. After a minute of new events without a `witnessedAt` the process logs "goes on without a witnessedAt", looks for another service and connects again. If reading the stored events again took more than a minute, it reads new ones for at least as long before that. So the longer the stretch, the later it notices that another service is back. Catching up in this case can need more than twice real-time delivery. If the service drops every connection before the stored events were read again, nothing new is stored until a connection lasts long enough.

With `orderedSource`, the served epoch becomes `<epoch>~<token>` after a move, because positions before and after cannot be compared. Keep your configured epoch unchanged.

## Accounts that were taken down

These rules protect **stored** holds. An unknown actor's takedown can be discarded if their first accepted record lands in a later transaction, even within the same read. Overlapping runs do not reconstruct skipped account events. See [account lifecycle](./moderation.md#account-lifecycle).

The replay after a move can bring old account events again, in a different order. An account known to be deactivated or taken down therefore stays hidden until an activation arrives that happened later, by the time it carries from its origin. An activation without such a time, or with the same one, does not show the account again.

When a deactivation lacks a usable origin time, its hold uses the validated witness or local receipt time, keeping a later plausible display time too. An arbitrary future display time cannot extend it. Existing holds are not rewritten.

This errs on the hidden side. If a real reactivation carries no usable time, the account stays hidden until the next one that does. An unstamped activation cannot undo an already proven release, even in the same batch. On a service that was never left, stream order decides. An activation there can lower the hold time left by a delayed deactivation. The next deactivation then uses that adjusted mark, even within one batch.

**This rule stays for good after the first move**, not only during the replay. From then on releasing a hold requires an origin time later than the greatest inactivity mark. A new deactivation starts a new hold even if its own origin time is lower. A takedown quarantined after a rollback cannot be lifted automatically, even by a later timestamp.

## When it stops instead

Contrail stays where it is and keeps retrying when no other service qualifies: none of the last commits is found there, its archive does not reach back far enough (about 36 hours), or it sends no `witnessedAt` on the events around those commits. It never skips to the newest events and never starts a backfill by itself.

| Error | Meaning | What to do |
| --- | --- | --- |
| has no saved commit to match | Nothing to match another service against, for example on a new database whose first service is down | Wait for the service. On a new, empty database you can list another service first and start over. |
| no witnessed time was saved | Several services are configured, but the saved position cannot be verified | Configure the current service alone until it has saved one |
| has rejected the saved cursor | One service said it does not have the saved position, and there is nothing to verify it with later | The host probably points at another instance. Rebuild. A second service does not help, because it needs a saved `witnessedAt` too. |
| does not continue at cursor, has not reached cursor | The service does not have the event we left at | With one service: if the original instance comes back, ingestion continues. Otherwise add a second service. If a `witnessedAt` and a commit were saved (see the query under Upgrade), ingestion moves by itself, to the other service or to the new instance. Rebuild only if they were not. |
| did not answer in time | The service did not finish opening the connection | Nothing, if it is short. With several services it counts as failing. |

A new database never starts on another service by time alone. That service's clock may differ, and events would be skipped without a trace.

## Limits

- **One service, valid but different number.** If the host points at another instance that already has the saved number on the first connection, at another event, nothing notices and events can be lost. If that instance replays older account events, an account that was taken down can also be shown again. Only several configured services check this on every connection. Once a number was rejected, it is not used again without proof.
- A new database starts at the current time, or at the start of its backfill, minus about 20 seconds, by the clock of its first service. If that clock is further behind, the first events can be missed. This is the same with one service and is not detected.
- Events the old service never delivered before its last saved position are not found again. Events the new service never saw are not found either.
- A clamped timestamp can locate a commit, never prove the overlap. If the full 70-second read cannot be checked, the search can try another commit. It never advances past a gap on trust. A run must be able to connect and reach another stamped event before its limits. If no such step is possible, ingestion can stay blocked. These bounds are not a guarantee of CPU headroom on Workers.
- Historical search windows hours apart cover delayed delivery, not permission for a fast live clock. A `witnessedAt` over five minutes ahead of local time is unusable, even on a service whose history looked fine.
- The two services may have seen events in a different order. More than 70 seconds of difference around the shared commit can lose events. If the latest operation is absent from the activity window, the search can fall back to estimating later activity from an older shared commit. Different delivery delays can then cause an unnecessary move or delay recovery. A sibling alone does not establish order without the matched operation.
- If the last event was removed from the service's archive, the position counts as lost and ingestion moves although nothing was wrong. This costs a replay and a new epoch. The same happens when a narrower configuration no longer selects the last event, unless it was the newest commit.
- During a replay an older deactivation can hide an active account until the newer activation is read again.
- Handle changes have no revision. A replay can briefly restore an older handle, and of two overlapping runs the slower one can leave its older handle until the next change or refresh.

A short December 2026 sample on the public US east and west services observed live `witnessedAt`, inclusive sequence replay with identical stamps, and timestamp selection by witness time. Stamps tied and the commit sets differed. This was not an outage test, a retention guarantee or a Worker benchmark. Only twelve account event pairs were comparable. Increasing origin times per account remain an assumption: if they go backwards, a real reactivation can stay hidden, or a stale activation can appear newer. Assess that risk before enabling a pool.

## Upgrade and rollback

The upgrade adds nine nullable columns to `cursor` and three columns to `account_state`. Existing positions are kept.

1. Stop all old writers and take a backup. Deploy the new version everywhere with your current single service. Older versions do not know about moves and could overwrite a position after one.
2. Let it save a checkpoint that includes a commit, then add the other services. Both values must be set:

   ```sql
   SELECT witnessed_us, anchors FROM cursor WHERE id = 1;
   ```

To return to one service **on this release**, keep the original configured epoch and pin the current service:

```sql
SELECT value FROM _contrail_meta WHERE key = 'jetstream_v2_service';
```

Never mix writer versions. To downgrade across writer formats, stop writers and serving, and restore a backup compatible with the target version or rebuild from trusted data. Do not run an old writer against the upgraded database, even on the same host.

If an older writer advances a marked cursor, initialization and ingestion refuse to continue. Restore the backup from before the downgrade or rebuild. Do not erase a rejection, edit `written_cursor`, copy a sequence between hosts or use stored record revisions to guess takedown history. Detection cannot prove that no old writer ran. A null marker on a pre-upgrade, unnamespaced cursor is expected. Existing quarantined takedowns (`account_state.held = 2`) remain hidden; rebuild from trustworthy history rather than clearing holds manually.
