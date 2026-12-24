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

1. No progress was saved for two minutes: the service fails, closes every connection, rejects the saved position, or is connected but silent.
2. Another service is reachable, holds the missing range, and shows events newer than the last saved one.

Until then the current service is retried at its exact position. If every service is quiet, nothing moves. Contrail does not move back when the first service recovers; it leaves the new one only for the same reasons.

## What happens to the position

Sequence numbers belong to one instance. The database therefore also keeps the `witnessedAt` of the last event accounted for, including events that stored nothing. A move resumes by time, 60 seconds before that position, or earlier if the old service was running behind. The first checkpoint on the new service changes the service, sequence and epoch in one transaction. Writers still on the old service are rolled back.

Events in the overlap are read again. Record revisions make that harmless, but delivery is at least once, not exactly once.

With `orderedSource`, the served epoch becomes `<epoch>~<token>` after a move, because positions before and after cannot be compared. Keep your configured epoch unchanged.

## When it does not move

- The service never sent `witnessedAt`, or the other one does not.
- The missing range is older than what the other service keeps (about 36 hours).
- The other service's clock is more than 30 seconds behind.

Contrail then stays where it is and keeps retrying. A failing service shows up as failed scheduled runs or logged connection errors; a silent one does not raise an error. It never skips to the newest events and never starts a backfill by itself.

## Limits

- Events the old service never delivered before its last saved position are not found again. If it dropped events silently while still advancing, only a backfill helps, and a backfill cannot see deletes.
- A host name that starts pointing at another instance is noticed by reading the last event again. With a single entry in `jetstreams` this check is off, as before.
- If the last event was removed from the service's archive, that check fails too, and ingestion moves by time although nothing was wrong. This costs a replay and a new epoch.
- Clock differences beyond the overlap can skip events. Clocks far behind are refused, but only from a few sampled events.
- While all filters are quiet for more than two minutes, every scheduled run also asks the other services, up to 3 seconds each.
- Handle changes have no revision, so a replay can briefly restore an older handle.

## Upgrade and rollback

The upgrade adds five nullable columns to `cursor`. Existing positions are kept.

1. Deploy the new version everywhere with your current single service. Older versions do not know about moves and could overwrite a position after one.
2. Let it save at least one checkpoint, then add the other services.

To return to one service, or to an older version, first look up where ingestion is:

```sql
SELECT value FROM _contrail_meta WHERE key = 'jetstream_v2_service';
SELECT epoch FROM source_position WHERE id = 1;
```

If it never moved, just go back. Otherwise configure that service as the only one. An older version also needs `orderedSource.epoch` set to the epoch shown, including the token. With any other value it refuses to start and changes nothing.
