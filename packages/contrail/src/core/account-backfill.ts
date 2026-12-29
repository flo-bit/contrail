import { getMetaValues } from "./db/meta";
import { bootstrapLabelStream } from "./labels/subscribe";
import { activeHiddenSql, hasCountedRelations } from "./moderation";
import { drainLabelPage, runModerationRecounts, type BootstrapBudget } from "./moderation-sync";
import type { ContrailConfig, Database } from "./types";

export interface AccountCoverage {
  source: string;
  checked: number;
  /** All currently hidden queued accounts, regardless of which rule hid them. */
  hidden: number;
  /** Includes failed checks waiting for retry. */
  pending: number;
  failed: number;
  seeded: boolean;
  stream: boolean;
  /** Database-wide due visibility recounts, not future expiries. */
  recountsPending?: boolean;
  complete: boolean;
}

/** One opportunistic page at a time during import. The durable queue, not
 * the offered batches, is authoritative on resume and at handoff. */
export function accountBackfill(db: Database, config: ContrailConfig,
  deadline: () => number = () => Infinity, signal?: AbortSignal) {
  const sources = config.labels?.sources.filter(s => !s.records && s.scope === "accounts" && s.subjects === "known") ?? [];
  if (!sources.length) return;
  const started = Date.now();
  const until = () => Math.min(deadline(), started + 18 * 60 * 60_000);
  const remaining = () => until() - Date.now();
  const budget: BootstrapBudget = { due: started, failures: new Map(), stopped: new Set(), pages: new Map() };
  let running: Promise<void> | undefined;
  const ready: typeof sources = [];
  const scoped = { ...config, labels: { ...config.labels, sources: ready } };
  let initialized = false;

  async function initialize() {
    if (initialized) return;
    for (const source of sources) {
      signal?.throwIfAborted();
      if (remaining() <= 0) break;
      if (ready.includes(source)) continue;
      if (source.backfill === false) {
        // A missing live cursor is not a replay boundary. Do not start any
        // checks for this source until we can hand off to cron without a gap.
        const row = await db.prepare("SELECT cursor FROM labeler_cursors WHERE did = ?")
          .bind(source.did).first<{ cursor: number }>();
        if (!Number(row?.cursor) && !await bootstrapLabelStream(db, config, source, Math.min(10_000, remaining()), true)) continue;
      }
      ready.push(source);
    }
    initialized = true;
  }

  async function page(authors?: string[]) {
    signal?.throwIfAborted();
    if (remaining() <= 0) return false;
    await initialize();
    const result = await drainLabelPage(db, scoped, Math.min(until(), Date.now() + 30_000), 40, 2, budget, authors);
    return result.attempted > 0 || result.seeded;
  }

  let prefetchFailed = false;
  return {
    offer(authors: string[], identities?: Promise<void>) {
      if (running || prefetchFailed || !authors.length) return;
      const batch = authors.slice(0, 40);
      running = Promise.resolve(identities).then(() => page(batch))
        .then(() => {}, error => {
          // All admitted authors were queued with the record checkpoint. The
          // authoritative drain below can retry a failed opportunistic read.
          prefetchFailed = true;
          (config.logger ?? console).warn(`[labels] account prefetch failed: ${error}`);
        }).finally(() => { running = undefined; });
    },
    join: () => running,
    async finish(): Promise<AccountCoverage[]> {
      await running;
      while (await page()) { /* drain only work due at startup, never sleep for retries */ }
      const streams = new Set<string>();
      for (const source of sources) {
        signal?.throwIfAborted();
        // Consume assertions and retractions issued during the lookups. The
        // persisted sequence, not stream silence, is the handoff to cron.
        if (ready.includes(source) && await bootstrapLabelStream(db, config, source,
          Math.min(2_000, remaining()), false)) streams.add(source.did);
      }
      // Hides and retractions after the projection rebuild can change parent
      // counts. Leave future expiries to cron and bound work on a live DB.
      let recountsPending = false;
      if (hasCountedRelations(config)) {
        const end = Math.min(until(), Date.now() + 10 * 60_000);
        while (Date.now() < end) {
          signal?.throwIfAborted();
          if (!await runModerationRecounts(db, config, end)) break;
        }
        recountsPending = !!await db.prepare("SELECT 1 FROM moderation_recount_queue WHERE due_at <= ? LIMIT 1")
          .bind(Math.floor(Date.now() / 1000)).first();
      }
      const coverage: AccountCoverage[] = [];
      for (const source of sources) {
        const stream = streams.has(source.did);
        const seed = `label_account_seed:${source.did}`;
        const gap = `label_recheck:${source.did}`;
        const meta = await getMetaValues(db, [seed, gap]);
        const seeded = meta.get(seed) === "done" && !meta.has(gap);
        const row = await db.prepare(`SELECT COUNT(*) AS total, COALESCE(SUM(completed), 0) AS checked,
          COUNT(CASE WHEN completed = 0 AND retries > 0 THEN 1 END) AS failed,
          (SELECT COUNT(DISTINCT subject) FROM moderation_hidden h WHERE h.cid = '' AND ${activeHiddenSql("h")}
            AND EXISTS (SELECT 1 FROM label_backfill_queue q WHERE q.src = ? AND q.did = h.subject)) AS hidden
          FROM label_backfill_queue WHERE src = ?`).bind(source.did, source.did)
          .first<{ total: number; checked: number; failed: number; hidden: number }>();
        const checked = Number(row!.checked);
        const pending = Number(row!.total) - checked;
        coverage.push({ source: source.did, checked, hidden: Number(row!.hidden), pending,
          failed: Number(row!.failed), seeded, stream, ...(recountsPending ? { recountsPending } : {}),
          complete: seeded && stream && !pending && !recountsPending });
      }
      return coverage;
    },
  };
}
