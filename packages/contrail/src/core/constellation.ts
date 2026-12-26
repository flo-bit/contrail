import { isDid } from "@atcute/lexicons/syntax";
import { parse as parseTid } from "@atcute/tid";
import type { ContrailConfig, Database, Logger, Statement } from "./types";
import {
  DEFAULT_CONSTELLATION_URL,
  DEFAULT_FOLLOW_NSID,
  buildFeedTargetCaps,
  shortNameForNsid,
} from "./types";
import { createIngestEvent, ingestRecords } from "./ingest";
import { lookupKnownActorDids, pruneGrownFeeds } from "./db";
import { decideRepository, excludesByPds, repositoryExcludedByDid, type ExclusionLookupOptions } from "./exclusion";
import { getDialect, isPostgresDialect } from "./dialect";

const PAGE_LIMIT = 100;
const DID_FILTER_CHUNK = 50;

interface BacklinksPage {
  links?: Array<{
    did?: string;
    rkey?: string;
    /** Some Constellation versions return the full URI rather than did/rkey split. */
    uri?: string;
  }>;
  cursor?: string;
}

function getLogger(config: ContrailConfig): Logger {
  return config.logger ?? console;
}

/** Resolve effective Constellation config; null when disabled. */
function getConstellationSettings(
  config: ContrailConfig
): { url: string; userAgent: string } | null {
  const c = config.constellation;
  if (c === false) return null;
  if (c?.enabled === false) return null;
  return {
    url: c?.url ?? DEFAULT_CONSTELLATION_URL,
    userAgent: c?.userAgent ?? `contrail/${config.namespace}`,
  };
}

/** Find the configured short name for `app.bsky.graph.follow`, if any. */
function getFollowShort(config: ContrailConfig): string | null {
  const short = shortNameForNsid(config, DEFAULT_FOLLOW_NSID);
  return short ?? null;
}

interface BacklinkRow {
  did: string;
  rkey: string;
  uri: string;
}

function parseBacklink(entry: NonNullable<BacklinksPage["links"]>[number]): BacklinkRow | null {
  if (entry.did && entry.rkey && isDid(entry.did)) {
    return {
      did: entry.did,
      rkey: entry.rkey,
      uri: `at://${entry.did}/${DEFAULT_FOLLOW_NSID}/${entry.rkey}`,
    };
  }
  if (entry.uri) {
    const m = /^at:\/\/(did:[^/]+)\/app\.bsky\.graph\.follow\/([^/]+)$/.exec(entry.uri);
    if (m && isDid(m[1])) {
      return { did: m[1], rkey: m[2], uri: entry.uri };
    }
  }
  return null;
}

/** Filter a candidate-follower DID list to those already in our identities table. */
async function filterKnownDids(
  db: Database,
  candidates: string[]
): Promise<Set<string>> {
  const known = new Set<string>();
  for (let i = 0; i < candidates.length; i += DID_FILTER_CHUNK) {
    const chunk = candidates.slice(i, i + DID_FILTER_CHUNK);
    const placeholders = chunk.map(() => "?").join(",");
    const rows = await db
      .prepare(`SELECT did FROM identities WHERE did IN (${placeholders})`)
      .bind(...chunk)
      .all<{ did: string }>();
    for (const r of rows.results ?? []) known.add(r.did);
  }
  return known;
}

/** Fetch one page of getBacklinks. Returns null on non-2xx (caller decides whether to bail). */
async function fetchBacklinksPage(
  url: string,
  userAgent: string,
  subject: string,
  cursor?: string,
  timeoutMs = 10_000,
): Promise<BacklinksPage | null> {
  const u = new URL("/xrpc/blue.microcosm.links.getBacklinks", url);
  u.searchParams.set("subject", subject);
  u.searchParams.set("source", `${DEFAULT_FOLLOW_NSID}:.subject`);
  u.searchParams.set("limit", String(PAGE_LIMIT));
  if (cursor) u.searchParams.set("cursor", cursor);
  try {
    const res = await fetch(u.toString(), {
      headers: { "user-agent": userAgent, accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    return (await res.json()) as BacklinksPage;
  } catch {
    return null;
  }
}

/** For a newly-known subject DID, find existing followers via Constellation
 *  and ingest synthesized follow records into the configured follow table.
 *  Each page's follows backfill the followers' feeds, so the page prunes
 *  those feeds itself. A failed prune is logged and the backfill goes on: the
 *  follows matter more than the trim, which the recovery pass redoes.
 *  Best-effort: other failures are logged but not retried (caller can
 *  re-trigger). A throw can come after a page committed; the recovery pass
 *  trims whatever that leaves over cap. */
export async function backfillFollowersFromConstellation(
  db: Database,
  config: ContrailConfig,
  subjectDid: string
): Promise<number> {
  const { inserted, pages } = await backfillFollowerPages(db, config, subjectDid);
  if (inserted > 0) {
    getLogger(config).log(
      `[constellation] subject=${subjectDid} pages=${pages} inserted=${inserted}`
    );
  }
  return inserted;
}

interface FollowerPages {
  inserted: number;
  pages: number;
  /** Every page was read. */
  complete: boolean;
  /** Where to go on when not: the cursor of the next page. */
  cursor?: string;
  /** Not complete because a page could not be read, not for the deadline. */
  failed: boolean;
  /** Not complete because the caller said so: the subject is not eligible any
   * more, or the caller stopped after a page (another run has the subject, or
   * this one is ending). */
  ended?: "ineligible" | "stopped";
}

interface FollowerPagesFrom {
  cursor?: string;
  deadline?: number;
  /** Bounds for the `excludeRepos.pds` lookups of the followers. */
  exclusionLookup?: ExclusionLookupOptions;
  /** Asked before a page of follows is stored. False ends the backfill. */
  eligible?: () => Promise<boolean>;
  /** Called after a page is stored when another follows, with its cursor.
   * False ends the backfill. */
  onPage?: (next: string) => Promise<boolean>;
}

/** The pages of one subject, from `from.cursor` on and until `from.deadline`.
 *  Pages are stored under keys of their own, so one read twice changes nothing. */
async function backfillFollowerPages(
  db: Database,
  config: ContrailConfig,
  subjectDid: string,
  from: FollowerPagesFrom = {},
): Promise<FollowerPages> {
  const done = { inserted: 0, pages: 0, complete: true, failed: false };
  const settings = getConstellationSettings(config);
  if (!settings) return done;
  if (!isDid(subjectDid)) return done;
  const followShort = getFollowShort(config);
  if (!followShort) return done;
  const log = getLogger(config);

  let cursor = from.cursor;
  let inserted = 0;
  let pages = 0;

  while (true) {
    const left = (from.deadline ?? Infinity) - Date.now();
    if (left <= 0) return { inserted, pages, complete: false, cursor, failed: false };
    const page = await fetchBacklinksPage(
      settings.url,
      settings.userAgent,
      subjectDid,
      cursor,
      Math.min(10_000, left),
    );
    if (!page) {
      // What was read is kept. A request the deadline cut off is no failure
      // of the service.
      const cut = from.deadline !== undefined && Date.now() >= from.deadline;
      return { inserted, pages, complete: false, cursor, failed: !cut };
    }
    pages++;

    const rows: BacklinkRow[] = (page.links ?? [])
      .map(parseBacklink)
      .filter((r): r is BacklinkRow => r !== null && r.did !== subjectDid);

    if (rows.length > 0) {
      const known = await filterKnownDids(
        db,
        rows.map((r) => r.did)
      );
      const survivors = rows.filter((r) => known.has(r.did));
      const nowUs = Date.now() * 1000;
      const events = survivors.flatMap((row) => {
        try {
          const { timestamp } = parseTid(row.rkey);
          return [
            createIngestEvent({
              uri: row.uri,
              did: row.did,
              collection: DEFAULT_FOLLOW_NSID,
              rkey: row.rkey,
              operation: "create",
              cid: null,
              value: {
                $type: DEFAULT_FOLLOW_NSID,
                subject: subjectDid,
                createdAt: new Date(timestamp / 1000).toISOString(),
              },
              timeUs: timestamp,
              indexedAt: nowUs,
              // The backlink API has no record CID. TID-derived source metadata
              // is stable across repeated acquisitions, keeping feed fanout
              // idempotent while the shared validator treats this as synthetic.
              source: {
                id: "constellation",
                time_us: timestamp,
                revision: row.rkey,
                cursor: row.rkey,
              },
            }),
          ];
        } catch {
          return [];
        }
      });
      if (events.length > 0) {
        // The request may have taken a while, and the work may be old.
        if (from.eligible && !(await from.eligible())) {
          return { inserted, pages: pages - 1, complete: false, cursor, failed: false, ended: "ineligible" };
        }
        known.add(subjectDid);
        const ingest = await ingestRecords(db, events, config, {
          knownDids: known,
          ...(from.exclusionLookup ? { exclusionLookup: from.exclusionLookup } : {}),
        });
        inserted += ingest.accepted.length;
        // A page holds at most PAGE_LIMIT follows, each growing one feed per
        // capped collection, so this limit is never overflowed.
        try {
          await pruneGrownFeeds(
            db,
            config,
            ingest.accepted,
            PAGE_LIMIT * buildFeedTargetCaps(config).size
          );
        } catch (err) {
          log.warn(`[constellation] subject=${subjectDid} feed prune failed: ${err}`);
        }
      }
    }

    cursor = page.cursor ?? undefined;
    if (!cursor) break;
    // The page is stored: go on from the next one, whatever happens now.
    if (from.onPage && !(await from.onPage(cursor))) {
      return { inserted, pages, complete: false, cursor, failed: false, ended: "stopped" };
    }
  }

  return { inserted, pages, complete: true, failed: false };
}

// Follower backfill of scheduled ingestion. The batch that makes an actor
// known saves a marker for it in the same transaction, and the backfill runs
// after the cycle has saved its records. So a slow or failing Constellation
// never holds up ingestion, and a cycle that ends between the two loses
// nothing: the marker waits for the next one.
//
// A marker holds the page its actor has reached, and after a failure when to
// ask again. It is only changed by the run that read it as it is: a write
// names the value it replaces, so a run that is late changes nothing.

const PENDING_PREFIX = "follower-backfill:";
/** Where the last run got to. The next one starts after it and wraps around,
 * so that no marker waits behind the same first ones. Sorts before the markers. */
const PENDING_ROTATION_KEY = "follower-backfill-after";
/** Markers read at one time. This bounds memory, not the work of a run: one
 * lap over all markers, as far as the time goes. */
const PENDING_SLICE = 100;
/** Subjects asked for at one time. */
const PENDING_CONCURRENCY = 4;
/** A subject whose page failed is asked again after this long, twice as long
 * after every further failure, up to `PENDING_RETRY_MAX_MS`. It keeps its
 * marker and its page until it is done, however long the service is down. */
const PENDING_RETRY_MS = 60_000;
const PENDING_RETRY_MAX_MS = 30 * 60_000;
/** Failures in a row after which a cycle asks no more: the service is down. */
const PENDING_STOP_AFTER_FAILURES = 3;

/** Whether newly known actors get their followers from Constellation. */
export function followerBackfillEnabled(config: ContrailConfig): boolean {
  return Boolean(config.feeds) && getConstellationSettings(config) !== null && getFollowShort(config) !== null;
}

/** Mark `dids` for a follower backfill. For the batch that makes them known. */
export function pendingFollowerBackfillStatements(db: Database, dids: string[]): Statement[] {
  return dids.filter(isDid).map((did) =>
    db
      .prepare("INSERT INTO _contrail_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING")
      .bind(PENDING_PREFIX + did, "{}"),
  );
}

export interface FollowerBackfillDrain {
  /** Subjects whose followers were read to the end. */
  completed: number;
  /** Subjects left for a later cycle: no time, a page failed, or one failed
   * earlier and it is not time to ask again. */
  deferred: number;
  /** Subjects whose marker was removed without asking: excluded now, or not
   * known here any more. */
  retired: number;
  failures: number;
  inserted: number;
  /** A sample of what failed. */
  errors: string[];
}

/** Whether a write changed a row. An adapter that does not say is believed. */
function changedRow(result: unknown): boolean {
  const r = result as { changes?: number | bigint | null; meta?: { changes?: number | null } } | null | undefined;
  const changes = r?.changes ?? r?.meta?.changes;
  return changes === undefined || changes === null ? true : Number(changes) > 0;
}

/** Whether followers may still be stored for `subject`. A marker can be old:
 * it is no proof that the actor is still wanted here. Not excluded by DID or,
 * from what is saved, by PDS, and still known as live ingestion knows actors.
 * An account that is merely inactive stays: its records are kept and hidden. */
async function followerSubjectEligible(db: Database, config: ContrailConfig, subject: string): Promise<boolean> {
  if (!isDid(subject) || repositoryExcludedByDid(config, subject)) return false;
  if (!(await lookupKnownActorDids(db, config, [subject])).has(subject)) return false;
  // No request for this: a host that is not known yet is admitted, as in ingestion.
  if (excludesByPds(config)) {
    return (await decideRepository(db, config, subject, { lookup: new Set() })) !== "excluded";
  }
  return true;
}

/** Run pending follower backfills until `deadline`. The page an actor reached
 *  is saved after every page that was stored. One that is cut off goes on from
 *  there, one that fails is asked again later, and the next run starts with
 *  the markers after the ones this run started. Does not reject for a failing
 *  database once it has started: it stops, waits for the requests that are
 *  open, and says so in `errors`. */
export async function drainPendingFollowerBackfills(
  db: Database,
  config: ContrailConfig,
  deadline: number,
  /** Shared bounds for `excludeRepos.pds` lookups of followers. */
  exclusionLookup: ExclusionLookupOptions = { deadline },
): Promise<FollowerBackfillDrain> {
  const result: FollowerBackfillDrain = { completed: 0, deferred: 0, retired: 0, failures: 0, inserted: 0, errors: [] };
  if (!followerBackfillEnabled(config) || Date.now() >= deadline) return result;
  // The table also holds other keys. A range on the primary key finds these;
  // PostgreSQL compares in byte order only when told to.
  const key = isPostgresDialect(getDialect(db)) ? 'key COLLATE "C"' : "key";
  const END = PENDING_PREFIX.slice(0, -1) + ";";
  const quiet = { ...config, logger: { log() {}, warn() {}, error() {} } };
  let failuresInARow = 0;
  // A database that fails ends the run: nothing more is started.
  let storageError: unknown;
  const stopped = () =>
    storageError !== undefined || Date.now() >= deadline || failuresInARow >= PENDING_STOP_AFTER_FAILURES;
  const note = (message: string) => void (result.errors.length < 3 && result.errors.push(message));

  const one = async (row: { key: string; value: string }) => {
    const subject = row.key.slice(PENDING_PREFIX.length);
    let state: { cursor?: string; attempts?: number; retryAt?: number } = {};
    try {
      state = JSON.parse(row.value) ?? {};
    } catch {
      // Start over.
    }
    // Not yet: it waits, and the subjects after it get their turn.
    if ((state.retryAt ?? 0) > Date.now()) {
      result.deferred++;
      return;
    }
    // The marker as this run knows it. A write replaces exactly that, or
    // nothing: then another run has changed it, and this one lets go.
    let seen = row.value;
    const write = async (next: string | null): Promise<boolean> => {
      const written = await (next === null
        ? db.prepare("DELETE FROM _contrail_meta WHERE key = ? AND value = ?").bind(row.key, seen)
        : db.prepare("UPDATE _contrail_meta SET value = ? WHERE key = ? AND value = ?").bind(next, row.key, seen)
      ).run();
      if (!changedRow(written)) return false;
      if (next !== null) seen = next;
      return true;
    };
    const eligible = () => followerSubjectEligible(db, config, subject);
    const backoff = (cursor: string | undefined, attempts: number) =>
      JSON.stringify({
        ...(cursor ? { cursor } : {}),
        attempts,
        retryAt: Date.now() + Math.min(PENDING_RETRY_MAX_MS, PENDING_RETRY_MS * 2 ** (attempts - 1)),
      });

    if (!(await eligible())) {
      if (await write(null)) result.retired++;
      return;
    }
    // The page reached, as it is saved.
    let reached = state.cursor;
    let pages: FollowerPages;
    try {
      pages = await backfillFollowerPages(db, quiet, subject, {
        cursor: state.cursor,
        deadline,
        exclusionLookup,
        eligible,
        onPage: async (next) => {
          // Progress, which also starts the count of failures over.
          if (!(await write(JSON.stringify({ cursor: next })))) return false;
          reached = next;
          // Not a further page once the run is ending.
          return !stopped();
        },
      });
    } catch (error) {
      // The database failed while a page was stored or its progress saved.
      // The page is not passed over. Try to put the subject back, so that one
      // page that cannot be stored does not come up first every time.
      result.failures++;
      result.deferred++;
      note(`follower backfill failed for ${subject}: ${String(error)}`);
      await write(backoff(reached, (reached === state.cursor ? state.attempts ?? 0 : 0) + 1)).catch(() => {});
      throw error;
    }
    result.inserted += pages.inserted;
    if (pages.complete) {
      failuresInARow = 0;
      if (await write(null)) result.completed++;
      return;
    }
    if (pages.ended === "ineligible") {
      if (await write(null)) result.retired++;
      return;
    }
    result.deferred++;
    // Cut off by the deadline or stopped after a page: its page is saved.
    if (!pages.failed) return;
    result.failures++;
    failuresInARow++;
    await write(backoff(pages.cursor, (pages.pages > 0 ? 0 : state.attempts ?? 0) + 1));
  };

  const saveRotation = (after: string) =>
    db
      .prepare(
        "INSERT INTO _contrail_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .bind(PENDING_ROTATION_KEY, after)
      .run();
  // One read tells where the last run got to and whether anything waits, so
  // that a run with nothing to do costs one read. The rotation key sorts
  // right before the markers.
  const head = await db
    .prepare(`SELECT key, value FROM _contrail_meta WHERE ${key} >= ? AND ${key} < ? ORDER BY ${key} LIMIT 2`)
    .bind(PENDING_ROTATION_KEY, END)
    .all<{ key: string; value: string }>();
  const rotation = head.results?.find((row) => row.key === PENDING_ROTATION_KEY);
  if (!head.results?.some((row) => row.key.startsWith(PENDING_PREFIX))) return result;
  const start = rotation?.value.startsWith(PENDING_PREFIX) ? rotation.value : PENDING_PREFIX;
  let lastStarted: string | undefined;
  let savedRotation = start;
  try {
    // From after `start` to the end, then from the beginning up to `start`:
    // one lap at most, a slice at a time, while there is time.
    let after = start;
    let wrapped = start === PENDING_PREFIX;
    while (!stopped()) {
      const rows = await db
        .prepare(
          `SELECT key, value FROM _contrail_meta WHERE ${key} > ? AND ${key} ${wrapped && start !== PENDING_PREFIX ? "<=" : "<"} ? ORDER BY ${key} LIMIT ?`,
        )
        .bind(after, wrapped && start !== PENDING_PREFIX ? start : END, PENDING_SLICE)
        .all<{ key: string; value: string }>();
      const queue = rows.results ?? [];
      const read = queue.length;
      if (read > 0) {
        after = queue.at(-1)!.key;
        if (lastStarted === undefined) {
          // Before anything is asked: a run that is killed must not come back
          // to the same first subjects either.
          savedRotation = queue[Math.min(PENDING_CONCURRENCY, read) - 1]!.key;
          await saveRotation(savedRotation);
        }
        const worker = async () => {
          while (queue.length > 0 && !stopped()) {
            const row = queue.shift()!;
            lastStarted = row.key;
            try {
              await one(row);
            } catch (error) {
              storageError ??= error;
            }
          }
        };
        // Workers do not reject, so every one has ended when this has.
        await Promise.all(Array.from({ length: Math.min(PENDING_CONCURRENCY, read) }, worker));
        // Not started: they wait as they are.
        result.deferred += queue.length;
      }
      if (read < PENDING_SLICE) {
        if (wrapped) break;
        wrapped = true;
        after = PENDING_PREFIX;
      }
    }
  } catch (error) {
    storageError ??= error;
  }
  if (lastStarted !== undefined && lastStarted !== savedRotation) {
    await saveRotation(lastStarted).catch((error) => void (storageError ??= error));
  }
  if (storageError !== undefined) note(`follower backfill stopped: ${String(storageError)}`);
  return result;
}
