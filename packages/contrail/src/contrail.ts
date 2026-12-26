import type {
  ContrailConfig,
  Database,
  ResolvedContrailConfig,
} from "./core/types";
import {
  optimizeAnalysisLimit,
  resolveConfig,
  validateConfig,
} from "./core/types";
import { initSchema } from "./core/db/schema";
import {
  bindRecordValidationLexicons,
  prepareRecordValidation,
} from "./core/validation";
import { getIngestDiagnostics } from "./core/diagnostics";
import { optimizeDatabase } from "./core/db/optimize";
import {
  assertServingSourceCompatibility,
  queryRecords,
  type QueryOptions,
} from "./core/db/records";
import {
  createIngestState,
  ignoredScheduledIngestOptions,
  runScheduledIngest,
  scheduledIngestReadMs,
  type ScheduledIngestInternals,
  type IngestState,
  type ScheduledIngestOptions,
} from "./core/jetstream";
import {
  backfillPending,
  discoverAndBackfill,
  discoverDIDs,
  retryPendingBackfills,
  type BackfillAllOptions,
  type BackfillRetryOptions,
  type BackfillRetryResult,
} from "./core/backfill";
import { getBackfillStatus, type BackfillStatus } from "./core/status";
import {
  processNotifyUris,
  type NotifyResult,
} from "./core/router/notify";
import {
  runPersistent as runPersistentIngestion,
  type PersistentIngestOptions,
} from "./core/persistent";
import {
  runLabelIngestCycle,
  runPersistentLabels as runPersistentLabelsImpl,
  type PersistentLabelsOptions,
} from "./core/labels/subscribe";
import { createApp, createRouterApp, type CreateAppOptions } from "./core/router";
import {
  needsModerationCycle,
  runModerationCycle,
  runPersistentModeration,
} from "./core/moderation-sync";
import {
  getGraphStatus,
  mergeSources,
  viewerGraphSource,
  syncGraph,
  type GraphSelection,
  type GraphSyncState,
  type GraphViewer,
  type SyncGraphOptions,
} from "./core/graphs";
import type { Hono } from "hono";

export interface ContrailOptions extends ContrailConfig {
  db?: Database;
  /** Exact generated/pinned runtime Lexicon bundle used by collections with
   * `validate: true`. Method Lexicons in the same bundle are harmless. */
  lexicons?: object[];
}

export class Contrail {
  readonly config: ResolvedContrailConfig;
  private _db?: Database;
  private _ingestState: IngestState = createIngestState();
  /** Databases already initialized by this instance. Scheduled ticks must not
   * re-apply moderation policy each time: two overlapping deployments with
   * different policies would otherwise keep replacing each other's job. */
  private _initialized = new WeakMap<Database, Promise<void>>();

  constructor(options: ContrailOptions) {
    const { db, lexicons, ...configInput } = options;
    this.config = resolveConfig(configInput);
    validateConfig(this.config);
    if (lexicons) bindRecordValidationLexicons(this.config, lexicons);
    // Preserve early failure when a caller supplied a bundle directly.
    // Otherwise init/app binds the runtime's generated bundle first.
    if (lexicons) prepareRecordValidation(this.config);
    this._db = db;
  }

  private getDb(db?: Database): Database {
    const d = db ?? this._db;
    if (!d) throw new Error("No database provided. Pass db to constructor or to this method.");
    return d;
  }

  /** Initialize the database schema. */
  async init(db?: Database): Promise<void> {
    const database = this.getDb(db);
    const ready = (async () => {
      prepareRecordValidation(this.config);
      await initSchema(database, this.config);
      await assertServingSourceCompatibility(
        database,
        this.config.orderedSource,
      );
    })();
    this._initialized.set(database, ready);
    try {
      await ready;
    } catch (error) {
      if (this._initialized.get(database) === ready) this._initialized.delete(database);
      throw error;
    }
  }

  /** Initialize once per database for recurring ingestion entry points. */
  private ensureInitialized(database: Database): Promise<void> {
    return this._initialized.get(database) ?? this.init(database);
  }

  /** Refresh the SQLite query-planner statistics (bounded `PRAGMA optimize`) so
   *  multi-predicate queries pick the selective index. No-op on Postgres. Safe
   *  to call on a schedule; the ingest tick runs this automatically when
   *  `config.maintenance.optimize` is enabled, so most consumers don't need to
   *  call it directly. */
  async optimize(db?: Database): Promise<void> {
    await optimizeDatabase(this.getDb(db), optimizeAnalysisLimit(this.config));
  }

  /** Read private aggregate ingest rejection counters. */
  async diagnostics(db?: Database) {
    return getIngestDiagnostics(this.getDb(db));
  }

  /** Query records from a collection. With `networkOf`, only records by
   *  accounts that DID points at in the selected graphs (see `graphs`).
   *
   *  Pass `viewer` with the DID your server authenticated for this request
   *  (a session, never a request parameter). When it equals `networkOf`, the
   *  viewer's graphs are synced as needed: awaited the first time, refreshed
   *  in the background (through `waitUntil`, if given) once stale. Without
   *  `viewer`, or for someone else's network, the query only reads what is
   *  stored and throws `GraphNotSynced` if that is not complete. */
  async query(
    collection: string,
    options?: Omit<QueryOptions, "collection"> & Partial<GraphSelection> & GraphViewer,
    db?: Database
  ) {
    const { networkOf, graphs, viewer, waitUntil, ...rest } = options ?? {};
    const d = this.getDb(db);
    if (networkOf === undefined) {
      if (graphs?.length) throw new TypeError("graphs requires networkOf");
      return queryRecords(d, this.config, { collection, ...rest });
    }
    const graph = await viewerGraphSource(d, this.config, { networkOf, graphs }, { viewer, waitUntil });
    // Same answer as the HTTP route for an actor hidden by moderation.
    if (graph === "hidden") return { records: [] };
    return queryRecords(d, this.config, {
      collection,
      ...rest,
      source: mergeSources(rest.source, graph),
    });
  }

  /** Fetch an actor's outgoing relationships from their PDS and store them
   *  for `networkOf` reads. Call it for a signed-in viewer (on sign-in and on
   *  later visits): a membership younger than `maxAgeMs` is reused without a
   *  request, and a failed refresh keeps the last complete one. This is the
   *  only way graph membership is acquired; reads never fetch. Like queries,
   *  it expects `init()` to have run with the current config. */
  async syncGraph(
    actor: string,
    options?: SyncGraphOptions,
    db?: Database,
  ): Promise<GraphSyncState[]> {
    return syncGraph(this.getDb(db), this.config, actor, options);
  }

  /** Stored graph state for an actor, without any request. */
  async graphStatus(
    actor: string,
    graphs?: readonly string[],
    db?: Database,
  ): Promise<GraphSyncState[]> {
    return getGraphStatus(this.getDb(db), this.config, actor, graphs);
  }

  /** Run one ingestion cycle: catches up records from Jetstream and — when
   * `config.labels` is set — labels from each configured labeler in parallel.
   * The record cycle reads, saves what it read in batches of 50 records, each
   * with the position it reaches, and reads on while there is a backlog,
   * within a fixed deadline of 50 seconds. `options` are those of earlier
   * releases and have no effect; passing any logs a warning. */
  async ingest(options?: ScheduledIngestOptions, db?: Database): Promise<void> {
    const ignored = ignoredScheduledIngestOptions(options);
    if (ignored && !this._ingestState.optionsWarned) {
      (this.config.logger ?? console).warn(`[ingest] ${ignored}`);
      this._ingestState.optionsWarned = true;
    }
    await this.runCycle({}, db);
  }

  private async runCycle(internals: ScheduledIngestInternals, db?: Database): Promise<void> {
    const d = this.getDb(db);
    await this.ensureInitialized(d);
    // The cycle would otherwise initialize the schema a second time.
    this._ingestState.schemaInitialized = true;
    const budget = { maxDrainMs: scheduledIngestReadMs(internals.deadlineMs) };
    const tasks: Promise<void>[] = [
      runScheduledIngest(d, this.config, internals, this._ingestState),
    ];
    if (this.config.labels) {
      tasks.push(runLabelIngestCycle(d, this.config, budget.maxDrainMs));
    }
    if (needsModerationCycle(this.config)) {
      tasks.push(
        runModerationCycle(d, this.config, Date.now() + Math.min(budget.maxDrainMs, 10_000)).then(() => {}),
      );
    }
    await Promise.all(tasks);
  }

  /** Long-lived ingestion: streams records via Jetstream and — when
   *  `config.labels` is set — labels via per-labeler `subscribeLabels` sockets.
   *  Both honor the supplied `signal` and shut down cleanly together. */
  async runPersistent(options?: Omit<PersistentIngestOptions, 'logger'>, db?: Database): Promise<void> {
    const d = this.getDb(db);
    await this.ensureInitialized(d);
    const tasks: Promise<void>[] = [
      runPersistentIngestion(d, this.config, {
        ...options,
        logger: this.config.logger,
      }),
    ];
    if (this.config.labels) {
      tasks.push(
        runPersistentLabelsImpl(d, this.config, {
          signal: options?.signal,
          batchSize: options?.batchSize,
          flushIntervalMs: options?.flushIntervalMs,
          logger: this.config.logger,
        }),
      );
    }
    if (needsModerationCycle(this.config)) {
      tasks.push(runPersistentModeration(d, this.config, { signal: options?.signal }));
    }
    await Promise.all(tasks);
  }

  /** Run *only* the labeler ingestion cycle. Escape hatch for callers who
   *  want to run record and label ingestion in separate processes / workers.
   *  `ingest()` already covers the typical case. */
  async ingestLabels(
    options?: { timeoutMs?: number },
    db?: Database,
  ): Promise<void> {
    if (!this.config.labels) return;
    await runLabelIngestCycle(this.getDb(db), this.config, options?.timeoutMs);
  }

  /** Run *only* the persistent labeler ingestion. Escape hatch counterpart
   *  to `ingestLabels()`. `runPersistent()` covers the typical case. */
  async runPersistentLabels(
    options?: Omit<PersistentLabelsOptions, "logger">,
    db?: Database,
  ): Promise<void> {
    if (!this.config.labels) return;
    await runPersistentLabelsImpl(this.getDb(db), this.config, {
      ...options,
      logger: this.config.logger,
    });
  }

  /** Discover users from relays. Returns discovered DIDs. */
  async discover(db?: Database): Promise<string[]> {
    const d = this.getDb(db);
    const allDiscovered = new Set<string>();
    while (true) {
      const dids = await discoverDIDs(d, this.config, Infinity);
      if (dids.length === 0) break;
      for (const did of dids) allDiscovered.add(did);
    }
    return [...allDiscovered];
  }

  /** Backfill pending users' records from their PDS. */
  async backfill(
    options?: BackfillAllOptions,
    db?: Database
  ): Promise<number> {
    return backfillPending(this.getDb(db), this.config, options);
  }

  /** Retry a bounded slice of due or interrupted account backfills. Intended
   *  for scheduled runtimes; persisted backoff prevents hammering failures. */
  async retryBackfill(
    options?: BackfillRetryOptions,
    db?: Database
  ): Promise<BackfillRetryResult> {
    return retryPendingBackfills(this.getDb(db), this.config, options);
  }

  /** Discover every DID with records in the configured collections, then
   *  backfill their history. Logs progress via `config.logger` — supply
   *  `onProgress` to take over output, or pass a no-op logger in the config
   *  to silence the defaults. */
  async backfillAll(
    options?: BackfillAllOptions,
    db?: Database
  ): Promise<{
    discovered: number;
    backfilled: number;
    status: BackfillStatus;
  }> {
    const d = this.getDb(db);
    const logger = this.config.logger;
    const startedAt = Date.now();

    // Wrap the call with a throttled default progress logger when the
    // caller hasn't supplied their own. Throttle at 2s so we don't spam in
    // fast/local runs; final summary always prints.
    let effective = options;
    if (!options?.onProgress) {
      let lastLogAt = 0;
      effective = {
        ...options,
        onProgress: ({ records, usersComplete, usersTotal, usersFailed }) => {
          const now = Date.now();
          if (now - lastLogAt < 2_000) return;
          lastLogAt = now;
          const failStr = usersFailed > 0 ? `, ${usersFailed} failed` : "";
          logger?.log?.(
            `  ${records} records | ${usersComplete}/${usersTotal} users${failStr}`
          );
        },
      };
    }

    logger?.log?.("discovering users…");
    const result = await discoverAndBackfill(
      d,
      this.config,
      effective,
      (count) => {
        logger?.log?.(`  discovered ${count} users`);
        logger?.log?.("backfilling…");
      }
    );
    const discovered = result.discovered;
    const backfilled = result.backfilled;

    const status = await getBackfillStatus(d, this.config);
    const elapsedS = ((Date.now() - startedAt) / 1000).toFixed(1);
    const unresolved = status.accounts.retrying + status.accounts.failed;
    if (status.state === "complete" && unresolved > 0) {
      logger?.warn?.(
        `  done with deferred failures: ${status.accounts.complete}/${status.accounts.total} known accounts complete; ${status.accounts.retrying} retrying, ${status.accounts.failed} exhausted (${elapsedS}s)`
      );
    } else if (status.state === "complete") {
      logger?.log?.(
        `  done: ${backfilled} records; ${status.accounts.complete}/${status.accounts.total} known accounts complete in ${elapsedS}s`
      );
    } else {
      logger?.warn?.(
        `  interrupted: ${status.accounts.pending} known accounts still need an initial attempt (${elapsedS}s)`
      );
    }
    return { discovered: discovered.length, backfilled, status };
  }

  /** Immediately fetch and index specific records from their PDS. */
  async notify(
    uris: string | string[],
    db?: Database
  ): Promise<NotifyResult> {
    const uriList = Array.isArray(uris) ? uris : [uris];
    return processNotifyUris(this.getDb(db), this.config, uriList);
  }

  /** Build the Hono app for this Contrail instance. */
  app(options: AppOptions = {}): Hono {
    const { db, ...appOptions } = options;
    if (options.lexicons) {
      bindRecordValidationLexicons(this.config, options.lexicons);
    }
    prepareRecordValidation(this.config);
    return createApp(this.getDb(db), this.config, appOptions);
  }

  /** @internal Build a reusable Hono app that resolves per-request DB bindings
   *  from Hono env (falling back to the constructor DB if present). */
  _createRuntimeApp(options: CreateAppOptions = {}): Hono {
    if (options.lexicons) {
      bindRecordValidationLexicons(this.config, options.lexicons);
    }
    prepareRecordValidation(this.config);
    return createRouterApp(this._db, this.config, options);
  }

  /** @internal Whether this instance was constructed with a default DB. */
  _hasDefaultDb(): boolean {
    return this._db !== undefined;
  }

  /** Fetch-style handler built from `app()`. Use this from SvelteKit / Next /
   *  Workers / Bun — anything that takes `(request) => Response`. */
  handler(options: AppOptions = {}): (request: Request) => Promise<Response> {
    const app = this.app(options);
    return (request: Request) => app.fetch(request) as Promise<Response>;
  }
}

/** Overrides accepted by `Contrail.app()` and `Contrail.handler()`. Mirrors
 *  `CreateAppOptions` but lets the caller also override the DBs (falling back
 *  to the ones given to the Contrail constructor). */
export interface AppOptions extends CreateAppOptions {
  db?: Database;
}

/** @internal `Contrail.ingest` with other timing, for this package's dev
 * command and its tests. Not exported from the package and not supported:
 * applications cannot shape a scheduled cycle. */
export function ingestWithin(
  contrail: Contrail,
  internals: ScheduledIngestInternals,
  db?: Database,
): Promise<void> {
  return contrail["runCycle"](internals, db);
}
