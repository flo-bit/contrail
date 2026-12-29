# Labels

Subscribe to AT Protocol labelers and attach labels (plus author self-labels) to records and profiles.

## Configure

For new apps we recommend opting into Bluesky's moderation service for known accounts:

```ts
export default {
  namespace: "com.example",
  collections: {
    event: { collection: "community.lexicon.calendar.event" },
  },
  labels: {
    sources: [
      {
        did: "did:plc:ar7c4by46qjdydhdevvrndac",
        scope: "accounts",
        subjects: "known",
        backfill: false,   // start from now instead of replaying full labeler history
        enforce: true,     // hide !hide/!takedown in SQL regardless of caller headers
      },
    ],
  },
};
```

## Account coverage

- `scope: "accounts"` accepts bare DID labels only. Without `scope`, Contrail accepts both account and record labels and includes `at://DID/*` in known-subject history queries. Bluesky's labeler currently rejects that wildcard.
- `subjects: "known"` uses the same evidence as `discover: false`: identities, authors of discoverable records (even without an identity row), and ordinary repository backfills. A `repos`-only record or scoped backfill alone does not qualify.
- `enforce: true` hides accounts and their records for active `!takedown` or `!hide` labels regardless of request headers. Other values such as `!warn` are for your UI. Use `values` to restrict the labels stored. [Account events](./moderation.md#account-lifecycle) apply separately. Public labels and account events do not reproduce every Bluesky AppView decision.
- `backfill: false` starts the live subscription from now. It does **not** disable per-DID `queryLabels` checks. New authors, including Alluvium imports, enter a durable queue. Scheduled `contrail.ingest()` or `contrail.runPersistent()` drains it in the background. The label-only stream and one-off `contrail backfill` do not themselves drain this queue. The command subscribes only to historical streams. It skips `backfill: false` and records-backed sources, even when other sources have history enabled.

### Adding a new source to an existing index

A new known-account source needs no manual database edits. Each moderation cycle seeds up to 100 distinct DIDs from one table for one source, then attempts up to 100 queued pages across sources. Contrail checks identities first, then relay backfills and discoverable collections. A fresh Alluvium import already queues record authors as it loads, so only the first two checks are needed. Re-adding a source picks up authors indexed while it was off, without repeating completed checks. Accounts can remain visible during this pass or while requests retry. History depends on what the labeler returns; this is not a periodic rescan.

For a read-only progress check, wait for the seed marker to say `done` and check for pending rows (`completed = 0`, including retries):

```sql
SELECT value FROM _contrail_meta
WHERE key = 'label_account_seed:did:plc:ar7c4by46qjdydhdevvrndac';
SELECT completed, COUNT(*) FROM label_backfill_queue
WHERE src = 'did:plc:ar7c4by46qjdydhdevvrndac' GROUP BY completed;
```

Use a fresh database and backfill **before changing an existing source's scope or trust policy**. Switching in place does not clear old record hides, reset cursors or repeat completed checks.

## Selecting labelers on requests

Callers choose labelers with the standard header (or `?labelers=did:plc:...`):

```text
Atproto-Accept-Labelers: did:plc:ar7c4by46qjdydhdevvrndac
```

Without either, Contrail uses `labels.defaults` (or all configured sources; set `defaults: []` to require opt-in). Applied labelers are echoed in `Atproto-Content-Labelers`, and attached on `record.labels` (including account labels and hydrated previews) and hydrated `profiles`.

Expired labels are dropped, CID-pinned labels only match that version, newer `neg: true` labels retract prior ones, and labels with `cts` more than five minutes in the future are rejected. Label signatures are stored but not currently verified.

## Live recovery

With `backfill: false`, a clean first connection that saw no frames gets one replay attempt from cursor zero. Contrail keeps only labels issued since the first connection, allowing five minutes of clock skew. If the replay cannot checkpoint, the first connection fails before saving a cursor, or the labeler reports `OutdatedCursor`, Contrail rejoins at the live tip instead of repeatedly requesting the entire log.

This can miss labels or retractions during a gap. For `subjects: "known"`, the first new checkpoint schedules a bounded recheck of previously queued DIDs. The `_contrail_meta` key `label_recheck:<source DID>` tracks this pass until all its pages are queued. A quiet source may not send that checkpoint immediately. Rechecks cannot recover labels the service no longer returns or infer a retraction from an empty response.

## Author self-labels

Records and profiles with canonical `com.atproto.label.defs#selfLabels` expose `selfLabels: [{ val: "nudity" }]` automatically at read time — no labeler config or migration needed. Contrail admits up to 10 nonempty entries per record (max 128 UTF-8 bytes each), deduplicates exact duplicates, and ignores oversized containers; custom handlers can call `extractSelfLabels(value)`.

Self-labels are author declarations, not trusted labeler claims: they never affect SQL visibility, counts, or pagination, and `!hide`/`!takedown` self-labels do nothing. Contrail returns `labels` and `selfLabels` separately so client UIs can render disclosure gates with author attribution.

For SQL enforcement, moderator actions, account lifecycle, and private reports, see [Moderation](./moderation.md).
