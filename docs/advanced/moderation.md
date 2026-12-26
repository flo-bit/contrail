# Moderation and account lifecycle

Contrail enforces hides/takedowns and account lifecycle in SQL, independent of `Atproto-Accept-Labelers`. Moderator actions are public repository records; user reports and resolution notes are private instance-owned data.

## Configure

```ts
const contrail = new Contrail({
  db,
  namespace: "example.app",
  collections: { post: { collection: "example.app.post" } },
  moderation: {
    moderators: ["did:plc:YOUR_MODERATOR"],
    // reports: false, // disable XRPC report routes (no serviceAuth needed)
  },
  serviceAuth: {
    audience: "did:web:api.example.com#contrail",
    methods: [], // report/inbox routes are protected automatically
  },
  labels: {
    sources: [
      {
        did: "did:plc:ar7c4by46qjdydhdevvrndac",
        backfill: false,
        enforce: true,
        subjects: "known",
        values: ["!takedown", "!hide", "!warn", "porn", "sexual", "nudity", "graphic-media", "spam"],
      },
    ],
  },
});
await contrail.init();
```

Run `contrail lexicons generate` after enabling moderation. Don't list moderator DIDs inside `labels.sources` — they are added automatically as records-backed sources. Note: changing `moderators` or labeler trust settings (`enforce`, `values`, `subjects`) on an already-populated database does not rewrite previously stored labels or hidden state — start with a fresh database and backfill when changing moderation policy.

## Public moderator actions

Publish `tools.atmo.moderation.action` records to a configured moderator's repo:

```json
{
  "$type": "tools.atmo.moderation.action",
  "subject": "did:plc:SUBJECT",
  "action": "!takedown",
  "createdAt": "2026-10-05T12:00:00Z"
}
```

- `subject`: DID (hides entire account) or AT URI (hides that record; optional `subjectCid` pins one version, optional `expiresAt` sets expiry).
- `!hide` / `!takedown` enforce in SQL (`404` on `getRecord`/`getProfile`, excluded from lists, search, network queries and relation counts). Other values attach as presentation labels.
- **Never put reasons, reporter identities, or notes in public actions** — the validator rejects extra fields; keep private context in reports.
- Delete the action record to undo it. Live ingestion + periodic PDS reconciliation keep actions in sync.

## Account lifecycle

Jetstream account events apply automatically for any actor this instance holds data for:

- `active: false` (`deleted`, `deactivated`, `takendown`, `suspended`) hides the actor and all their records in SQL. Deletion retains rows invisibly rather than treating an unverified event as a permanent purge.
- Reactivation restores visibility unless another hide/takedown applies. After ingestion has moved to another Jetstream service, only a reactivation that provably happened later does ([details](./jetstream-failover.md#accounts-that-were-taken-down)).
- Both writers apply account transitions in stream order, including repeated events for one actor. A batch that deletes the actor's last record still applies the account event. Each attempt checks the rows it will remove, including rows another writer inserted. A stored `repos`-scoped record counts for this purpose without making the publisher eligible for unrelated dependent records. A delete or a tombstone alone is not evidence that the actor was indexed.
- An account event for an actor with no local data is normally discarded. A scheduled read can retain it if the first record follows before the pending lookup runs (at most 100 unresolved events, fewer near the account limit). Backfill membership alone is not a record. For a first record in a later batch, the read checks admission against earlier mutations, including tombstones. A dependent put rejected for an unknown subject cannot displace an eligible version or a delete. A subject discovered in the same batch still counts. A stale, filtered, invalid or excluded first record does not qualify. Once saved, the account state persists even if a crash or subsequent policy change prevents the later batch from landing. This keeps the takedown in force on restart.
- When checking an arrival, the scheduled writer remembers actors and subjects confirmed in storage for the rest of that read, even if a batch deletes their last discoverable post. A proposed discovery does not count for earlier batches. A new read or restart checks storage again.
- If a peer makes a previously rejected arrival eligible, the scheduled writer rechecks the pending transitions in order when it reaches that actor again in the same read. Those unresolved transitions exist only in memory. If the read ends or restarts without saving a hold or record for the actor, a first eligible record in a later read can be visible. A hold already saved for a confirmed arrival survives a restart.
- After a service move, an overlapping writer can start after a pending takedown and save a later activation. If the original read covers that exact account checkpoint, it can supply the missing, stronger takedown evidence. A valid release still counts even if followed by an activation without an origin time. This does not apply events beyond the peer's saved checkpoint or repair history outside the read.
- Alluvium exports omit inactive/deleted accounts as of their head, but a fresh export alone does not establish ongoing account state.
- Built-in queries enforce visibility automatically. In custom raw-SQL queries, filter with `visibleRecordSql(alias)`.

## Enforcement & counts

- `moderation_hidden` is materialized in the same transaction as each hide, takedown, or account-state change. Expiry (`exp > now`) is checked on read, so expiry needs no cron.
- Visibility changes queue affected parents in `moderation_recount_queue` and recount them in bounded pages. Stored relation counts stay consistent with count filters, sorts, and cursors, and can lag a takedown by one moderation cycle.
- A record-scoped hide on a profile URI suppresses PDS read-through and identity-only fallback entries (other visible profile collections may still return). CID-pinned hides match only the indexed version.

## Private reports

### Standalone Worker (service-auth XRPC)

Report routes require a method-bound service JWT (`com.atproto.moderation.createReport`, `<namespace>.moderation.listReports`, `<namespace>.moderation.resolveReport`).

Store reports in a **separate stable database** so rebuilding the projection DB never wipes reports or rate-limit state:

```ts
// Cloudflare Worker:
export default createWorker(config, { reportsBinding: "REPORTS_DB" });

// Custom server:
import { initModerationReports } from "@atmo-dev/contrail";
await initModerationReports(reportsDb);
const app = contrail.app({ reportsDb });
```

### Embedded server (session auth)

If your app already has server-side sessions, set `moderation.reports: false` and call `createModerationReports` directly:

```ts
import { createModerationReports, initModerationReports } from "@atmo-dev/contrail";

await initModerationReports(reportsDb);
const reports = createModerationReports({ config: contrail.config, projectionDb, reportsDb });

await reports.create(session.did, { subject, reasonType, reason });
await reports.list(session.did, { status: "open", limit: 50, cursor });
await reports.resolve(session.did, { id, resolution, actionUri });
```

Your app owns session auth, CSRF protection, body limits, and `Cache-Control: no-store` on private responses.

### Client helpers (`@atmo-dev/contrail/moderation`)

Browser- and server-safe helpers: `submitReport`, `listReports`, `resolveReport`, `createModerationAction`, `deleteModerationAction`, `moderationOAuthScope`.

```ts
import { moderationOAuthScope, submitReport } from "@atmo-dev/contrail/moderation";

const service = {
  endpoint: "https://api.example.com",
  audience: "did:web:api.example.com#contrail",
  namespace: "example.app",
};
const scope = moderationOAuthScope(service); // pass `true` for moderator inbox scopes
await submitReport({
  client, // authenticated @atcute/client
  service,
  subject: { $type: "com.atproto.admin.defs#repoRef", did },
  reasonType: "com.atproto.moderation.defs#reasonSpam",
  reason,
});
```

Record and profile views return trusted `labels` and author `selfLabels` separately for client disclosure UI; wire your app's report dialog (for example `ReportDialog` from `@atmo-dev/kit`) and moderator inbox UI to the `@atmo-dev/contrail/moderation` helpers above.

## Operational caveats

- **Purge external caches:** clear app-owned CDN / OG-image caches when hiding a subject.
- **No silent report migration:** without `reportsDb`/`reportsBinding`, reports fall back to the projection DB and are lost if you replace it.
