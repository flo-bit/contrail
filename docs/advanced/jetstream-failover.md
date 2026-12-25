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
2. Another service has one of the last five commits Contrail read, and an event after the last saved one.

Until then the current service is retried at its exact position. If every service is quiet, nothing moves. Database errors never cause a move. Contrail does not move back when the first service recovers; it leaves the new one only for the same reasons.

The search for the other service has a time limit per run and continues in the next run, so a move can take several runs, with small drains more. In simulated runs with a one-minute cron and the default drain, ingestion had moved about 3.5 minutes after a host stopped answering, and about 6.5 minutes after a host kept connections open without sending anything. If a third service also hangs during the search, it can take 20 minutes or more. A long-lived process notices a silent connection only after one to two minutes.

## What happens to the position

Sequence numbers and clocks belong to one instance. A commit's repository revision is the same everywhere. A move looks for one of the last commits on the other service and reads without a break from 70 seconds before it up to it. It then starts at the first event of that read. The connection whose events are saved must show that event again, with the same number and `witnessedAt`, before anything is stored. The first checkpoint there changes the service, sequence and epoch in one transaction. Writers still on the old service are rolled back.

Events in the overlap are read again. Record revisions make that harmless, but delivery is at least once, not exactly once.

With several services, every connection must first show the last event that had a `witnessedAt` again. Events after it are stored, and may be read again next time.

If a scheduled run, or a connection of a long-lived process, ends with only events without a `witnessedAt`, the saved number still moves past what was stored. The next one starts at the same proof, reads over the stored events and goes on after them. This does not count as progress, so another service can take over after two minutes. The part to read again grows until an event has a `witnessedAt`:

- **Scheduled:** every such run logs an error. After two minutes without progress, reading again has to fit into half of `maxDrainMs`; the other half is kept for the other services. When it no longer fits, runs fail with "than can be read again in the time of one run". A larger `maxDrainMs` helps then.
- **Long-lived:** there is no such limit. After a minute of new events without a `witnessedAt` the process logs "goes on without a witnessedAt", looks for another service and connects again. If reading the stored events again took more than a minute, it reads new ones for at least as long before that. So the longer the stretch, the later it notices that another service is back. If the service drops every connection before the stored events were read again, nothing new is stored until a connection lasts long enough.

With `orderedSource`, the served epoch becomes `<epoch>~<token>` after a move, because positions before and after cannot be compared. Keep your configured epoch unchanged.

## Accounts that were taken down

The replay after a move can bring old account events again, in a different order. An account known to be deactivated or taken down therefore stays hidden until an activation arrives that happened later, by the time it carries from its origin. An activation without such a time, or with the same one, does not show the account again.

This errs on the hidden side. If a real reactivation carries no usable time, the account stays hidden until the next one that does. On a service that was never left, the order of the stream decides, as before.

**This rule stays for good after the first move**, not only during the replay. From then on every reactivation needs an origin time later than the last known deactivation.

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
- The search takes the oldest of the last five commits it finds on another service. If the first event it reads there, 70 seconds before that commit, has no `witnessedAt`, it stays where it is and does not try a later commit.
- The search reads for three seconds at a time, each time from ten seconds of history before the point it has reached. Ingestion may never move to a service that sends its history less than about four times as fast as it happened.
- The two services may have seen events in a different order. More than 70 seconds of difference around the shared commit can lose events.
- If the last event was removed from the service's archive, the position counts as lost and ingestion moves although nothing was wrong. This costs a replay and a new epoch. The same happens when a narrower configuration no longer selects the last event, unless it was the newest commit.
- During a replay an older deactivation can hide an active account until the newer activation is read again.
- Handle changes have no revision. A replay can briefly restore an older handle, and of two overlapping runs the slower one can leave its older handle until the next change or refresh.
- While all filters are quiet for more than two minutes, every scheduled run also asks the other services, within its normal drain time.

These parts rest on the published source of Jetstream and were not checked against a running public service: that live events carry `witnessedAt`, that a sequence cursor sends that event again with an identical `witnessedAt`, that a time cursor selects by it, and that the origin times of one account's events increase. Check them before relying on several services. If the first is wrong, nothing is saved with several services. If the second is wrong, every connection counts as a lost position. If the last is wrong, a real reactivation can stay hidden after a move.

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

If an older version kept running after a move, the new one stops with "an older release saved cursor". Stop the old one. The saved number may belong to the previous service, so the safe way on is a rebuild. Only if you had rolled back to the service shown above, and use no `orderedSource`, is the number right; then confirm it:

```sql
UPDATE cursor SET written_cursor = time_us WHERE id = 1;
```
