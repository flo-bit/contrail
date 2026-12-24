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
2. Another service has one of the last five commits Contrail stored, and an event after the last saved one.

Until then the current service is retried at its exact position. If every service is quiet, nothing moves. Database errors never cause a move. Contrail does not move back when the first service recovers; it leaves the new one only for the same reasons.

A long-lived process notices a silent connection only after one to two minutes, so a move can take several minutes in total.

## What happens to the position

Sequence numbers and clocks belong to one instance. A commit's repository revision is the same everywhere. A move looks for one of the last stored commits on the other service and starts 70 seconds before it, as that service saw it. The first checkpoint there changes the service, sequence and epoch in one transaction. Writers still on the old service are rolled back.

Events in the overlap are read again. Record revisions make that harmless, but delivery is at least once, not exactly once.

With `orderedSource`, the served epoch becomes `<epoch>~<token>` after a move, because positions before and after cannot be compared. Keep your configured epoch unchanged.

## When it stops instead

Contrail stays where it is and keeps retrying when no other service qualifies: none of the last commits is found there, its archive does not reach back far enough (about 36 hours), or it sends no `witnessedAt`. It never skips to the newest events and never starts a backfill by itself.

With several services, the saved position must have a `witnessedAt`. If none was ever saved, ingestion stops with an error that says so.

With **one** service, a saved sequence number that the service has never assigned stops ingestion with a `JetstreamPositionError`. That means the host now points at another instance. Later runs keep failing until the original event is found there again. To continue, add a second service, or rebuild.

## Limits

- **One service, valid but different number.** If the host points at another instance that already has the saved number, at another event, nothing notices and events can be lost. Only several configured services check this on every connection.
- Events the old service never delivered before its last saved position are not found again. Events the new service never saw are not found either.
- The two services may have seen events in a different order. More than 70 seconds of difference around the shared commit can lose events.
- A move needs a stored or filtered commit to match. If the configured collections had none since the upgrade, or the commits are gone from the other archive, it does not move.
- If the last event was removed from the service's archive, the position counts as lost and ingestion moves although nothing was wrong. This costs a replay and a new epoch.
- After a move, account status follows the order of the new service. During the replay an older deactivation can apply briefly. An older reactivation is held back if both events carry their origin time.
- Handle changes have no revision, so a replay can briefly restore an older handle.
- While all filters are quiet for more than two minutes, every scheduled run also asks the other services, within its normal drain time.

These parts rest on the published source of Jetstream and were not checked against a running public service: that live events carry `witnessedAt`, that a sequence cursor sends that event again with an identical `witnessedAt`, and that a time cursor selects by it. Check them before relying on several services. If the first is wrong, nothing moves. If the second is wrong, every connection counts as a lost position.

## Upgrade and rollback

The upgrade adds seven nullable columns to `cursor` and one to `account_state`. Existing positions are kept.

1. Deploy the new version everywhere with your current single service. Older versions do not know about moves and could overwrite a position after one.
2. Let it save a checkpoint that includes a commit, then add the other services.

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
