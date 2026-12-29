import { decodeFirst } from "@atcute/cbor";
import {
  CompositeDidDocumentResolver,
  type DidDocumentResolver,
  PlcDidDocumentResolver,
  WebDidDocumentResolver,
} from "@atcute/identity-resolver";
import type { Did } from "@atcute/lexicons";
import type { ContrailConfig, Database, Logger } from "../types";
import type { LabelerSource } from "./index";
import { applyLabels, type IncomingLabel } from "./apply";
import { validateExternalUrl } from "../client";
import { getMeta, setMeta } from "../db/meta";
import { sleepAbortable } from "../scheduling";

/** Optional network-override knobs accepted by labeler-endpoint resolution. */
export interface LabelerResolveOverrides {
  resolver?: DidDocumentResolver;
  additionalAllowedHosts?: string[];
  signal?: AbortSignal;
}

/** Reject endpoint URLs that point to private/internal addresses or non-HTTPS. */
export const validateEndpointUrl = validateExternalUrl;

const DEFAULT_DID_RESOLVER: DidDocumentResolver = new CompositeDidDocumentResolver({
  methods: {
    plc: new PlcDidDocumentResolver(),
    web: new WebDidDocumentResolver(),
  },
});

/** Look up the labeler service endpoint from a DID's `#atproto_labeler` service entry. */
export async function resolveLabelerEndpoint(
  did: string,
  networkOverrides?: LabelerResolveOverrides,
): Promise<string | null> {
  if (!did.startsWith("did:plc:") && !did.startsWith("did:web:")) return null;
  const resolver = networkOverrides?.resolver ?? DEFAULT_DID_RESOLVER;
  try {
    const doc = await resolver.resolve(did as Did<"plc"> | Did<"web">, {
      signal: networkOverrides?.signal ?? AbortSignal.timeout(5_000),
    });
    const endpoint = doc.service
      ?.find((s) => s.id === "#atproto_labeler")
      ?.serviceEndpoint?.toString();
    if (!endpoint) return null;
    if (!validateEndpointUrl(endpoint, networkOverrides?.additionalAllowedHosts ?? [])) {
      return null;
    }
    return endpoint;
  } catch {
    return null;
  }
}

export interface LabelerState {
  did: string;
  cursor: number;
  endpoint: string | null;
  resolved_at: number | null;
}

const ENDPOINT_TTL_MS = 6 * 60 * 60 * 1000;

/** Get cached `(endpoint, cursor)` for a labeler, resolving on cache miss or staleness. */
export async function getLabelerState(
  db: Database,
  did: string,
  endpointOverride: string | undefined,
  networkOverrides?: LabelerResolveOverrides,
): Promise<LabelerState | null> {
  const row = await db
    .prepare(
      "SELECT did, cursor, endpoint, resolved_at FROM labeler_cursors WHERE did = ?",
    )
    .bind(did)
    .first<LabelerState>();

  if (row) row.cursor = Number(row.cursor);
  let endpoint = endpointOverride ?? row?.endpoint ?? null;
  const stale =
    !row?.resolved_at || Date.now() - row.resolved_at > ENDPOINT_TTL_MS;

  if (!endpoint || (!endpointOverride && stale)) {
    endpoint = await resolveLabelerEndpoint(did, networkOverrides);
    if (!endpoint) return null;
    const now = Date.now();
    await db
      .prepare(
        `INSERT INTO labeler_cursors (did, cursor, endpoint, resolved_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(did) DO UPDATE SET endpoint = excluded.endpoint, resolved_at = excluded.resolved_at`,
      )
      .bind(did, row?.cursor ?? 0, endpoint, now)
      .run();
    return {
      did,
      cursor: row?.cursor ?? 0,
      endpoint,
      resolved_at: now,
    };
  }

  return {
    did,
    cursor: row?.cursor ?? 0,
    endpoint,
    resolved_at: row?.resolved_at ?? null,
  };
}

const DEFAULT_CYCLE_TIMEOUT_MS = 25_000;
const DEFAULT_BATCH_SIZE = 100;
/** Unflushed batches retained before the socket is closed for a retry. */
const MAX_BUFFERED_BATCHES = 20;
const DEFAULT_FLUSH_INTERVAL_MS = 5_000;
/** A quiet replay's cutoff (ms), or connecting/recover before a live checkpoint. */
const LIVE_SINCE_KEY_PREFIX = "labeler_live_since:";
const LIVE_SINCE_SKEW_MS = 5 * 60_000;

function getLogger(config: ContrailConfig): Logger {
  return config.logger ?? console;
}

/** One catch-up cycle for every configured labeler. Pump sources concurrently
 * under a shared deadline: subscribeLabels sockets normally stay open even
 * after catching up, so sequential pumps would starve all later sources.
 * Each source saves its own cursor before disconnecting. */
export async function runLabelIngestCycle(
  db: Database,
  config: ContrailConfig,
  timeoutMs = DEFAULT_CYCLE_TIMEOUT_MS,
): Promise<void> {
  if (!config.labels) return;
  const log = getLogger(config);
  const deadline = Date.now() + timeoutMs;

  await Promise.all(
    config.labels.sources.filter((source) => !source.records).map(async (source) => {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return;
      try {
        await pumpOneLabeler(
          db,
          source,
          log,
          remaining,
          /* persistent */ false,
          {},
          config,
        );
      } catch (err) {
        log.warn(`[labels] cycle for ${source.did} failed: ${err}`);
      }
    }),
  );
}

export interface PersistentLabelsOptions {
  signal?: AbortSignal;
  batchSize?: number;
  flushIntervalMs?: number;
  logger?: Logger;
}

/** Long-lived equivalent — keeps one socket per labeler open forever, with
 *  exponential backoff reconnect. Mirrors `runPersistent` for jetstream. */
export async function runPersistentLabels(
  db: Database,
  config: ContrailConfig,
  options: PersistentLabelsOptions = {},
): Promise<void> {
  if (!config.labels) return;
  const log = options.logger ?? config.logger ?? console;
  const signal = options.signal;

  const tasks = config.labels.sources.filter((s) => !s.records).map((source) =>
    runOneLabelerForever(db, source, log, signal, options, config),
  );
  await Promise.all(tasks);
}

async function runOneLabelerForever(
  db: Database,
  source: LabelerSource,
  log: Logger,
  signal: AbortSignal | undefined,
  options: PersistentLabelsOptions,
  config: ContrailConfig,
): Promise<void> {
  let attempts = 0;
  while (!signal?.aborted) {
    try {
      await pumpOneLabeler(
        db,
        source,
        log,
        /* timeoutMs */ Infinity,
        true,
        {
          signal,
          batchSize: options.batchSize ?? DEFAULT_BATCH_SIZE,
          flushIntervalMs: options.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS,
        },
        config,
      );
      attempts = 0;
    } catch (err) {
      if (signal?.aborted) break;
      log.error(`[labels] ${source.did} stream error: ${err}`);
      const delay = Math.min(1_000 * 2 ** attempts, 30_000);
      attempts++;
      log.log(`[labels] ${source.did} reconnecting in ${delay}ms (attempt ${attempts})`);
      await sleepAbortable(delay, signal);
    }
  }
}

/** Establish a replayable live boundary before querying accounts, or consume
 * a bounded slice after the checks. Never wait for a busy stream to go idle. */
export async function bootstrapLabelStream(
  db: Database, config: ContrailConfig, source: LabelerSource, timeoutMs: number, anchor: boolean,
): Promise<boolean> {
  if (timeoutMs <= 0) return false;
  try {
    return await pumpOneLabeler(db, source, getLogger(config), timeoutMs, false,
      { anchor }, config) === true;
  } catch (error) {
    getLogger(config).warn(`[labels] bootstrap stream ${source.did} failed: ${error}`);
    return false;
  }
}

interface PumpOptions {
  anchor?: boolean;
  signal?: AbortSignal;
  batchSize?: number;
  flushIntervalMs?: number;
}

/** Open a `subscribeLabels` WebSocket, drain frames into a buffer, flush
 *  the buffer to `labels` in batches, and persist the seq cursor. Returns
 *  when:
 *   - the labeler closes the socket cleanly (caught up + no more events)
 *   - `timeoutMs` is reached (cron mode)
 *   - `signal` is aborted (persistent mode)
 *   - an error tears the socket down (caller may retry) */
async function pumpOneLabeler(
  db: Database,
  source: LabelerSource,
  log: Logger,
  timeoutMs: number,
  persistent: boolean,
  pumpOpts: PumpOptions,
  config: ContrailConfig,
): Promise<boolean | undefined> {
  const deadline = Date.now() + timeoutMs;
  if (Date.now() >= deadline) return;
  const state = await getLabelerState(db, source.did, source.endpoint, {
    ...config.networkOverrides,
    ...(Number.isFinite(deadline)
      ? { signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())) }
      : {}),
  });
  if (Date.now() >= deadline) return;
  if (!state) {
    log.warn(`[labels] could not resolve labeler endpoint for ${source.did}; skipping`);
    return;
  }

  const liveOnly = source.backfill === false;
  const sinceKey = `${LIVE_SINCE_KEY_PREFIX}${source.did}`;
  const started = Date.now();
  let startCursor: number | null = state.cursor;
  let minCts: number | null = null;
  let recovering = false;
  let quietReplay = false;
  const since = liveOnly ? await getMeta(db, sinceKey) : null;
  if (liveOnly) {
    // Only a clean, quiet first connection earns one replay from zero.
    // An interrupted attempt (including a crash before the first checkpoint)
    // must return to the live tip, not get stuck replaying an enormous log.
    if (Number(since) > 0) minCts = Number(since) - LIVE_SINCE_SKEW_MS;
    if (state.cursor === 0) {
      // A concurrent reset invalidated the CLI's earlier boundary. Let the
      // next pass re-anchor, rather than silently jumping over a gap.
      if (pumpOpts.anchor === false) return false;
      // The CLI must never replay a live-only source from zero. Old checks
      // without a durable cursor need a fresh pass after joining the tip.
      if (pumpOpts.anchor) minCts = null;
      quietReplay = minCts !== null;
      recovering = pumpOpts.anchor
        ? !!await db.prepare(`SELECT 1 FROM label_backfill_queue WHERE src = ?
            AND (completed = 1 OR cursor IS NOT NULL) LIMIT 1`).bind(source.did).first()
        : since === "connecting" || since === "recover";
      if (!quietReplay) startCursor = null;
      // The CLI has not started any checks yet. A quiet or failed probe must
      // not consume cron's one quiet replay or leave an interrupted marker.
      if (!pumpOpts.anchor) await setMeta(db, sinceKey, recovering || quietReplay ? "recover" : "connecting");
    }
  }

  const url = buildWsUrl(state.endpoint!, startCursor);
  log.log(`[labels] connecting to ${source.did} (cursor=${startCursor ?? "now"})`);

  const ws = new WebSocket(url);
  ws.binaryType = "arraybuffer";

  const buffer: IncomingLabel[] = [];
  let highestSeq = state.cursor;
  let outdated = false;
  let closing = false;
  let failed = false;
  let flushPending: Promise<void> = Promise.resolve();
  let resolveDone!: () => void;
  let rejectDone!: (err: unknown) => void;
  const done = new Promise<void>((res, rej) => {
    resolveDone = res;
    rejectDone = rej;
  });

  const flush = (): Promise<void> => {
    const work = flushPending.catch(() => {}).then(async () => {
      // Freeze the seq with this exact batch, never checkpoint newer frames
      // received while SQL is in flight. Filter-only frames still advance.
      const seq = highestSeq;
      if (!buffer.length && seq <= state.cursor) return;
      const batch = buffer.splice(0);
      try {
        const firstCheckpoint = liveOnly && !state.cursor && seq > 0;
        const kept = await applyLabels(db, batch, {
          source,
          config,
          trailingStatements: [
            db.prepare(`INSERT INTO labeler_cursors (did, cursor)
              VALUES (?, ?)
              ON CONFLICT(did) DO UPDATE SET cursor = excluded.cursor
              WHERE excluded.cursor > labeler_cursors.cursor`)
              .bind(source.did, seq),
            // A successful CLI anchor joined the tip, not the quiet replay.
            ...(firstCheckpoint && pumpOpts.anchor && Number(since) > 0 ? [db.prepare(
              "DELETE FROM _contrail_meta WHERE key = ? AND value = ?",
            ).bind(sinceKey, since)] : []),
            // A quiet replay can span multiple bounded cycles. Keep its
            // timestamp cutoff until the source has to rejoin at the tip.
            ...(firstCheckpoint && quietReplay ? [db.prepare(
              "UPDATE _contrail_meta SET value = ? WHERE key = ? AND value = 'recover'",
            ).bind(String(minCts! + LIVE_SINCE_SKEW_MS), sinceKey)] : []),
            ...(firstCheckpoint && recovering && source.subjects === "known" ? [db.prepare(
              `INSERT INTO _contrail_meta (key, value) VALUES (?, ?)
               ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
            ).bind(`label_recheck:${source.did}`, JSON.stringify([crypto.randomUUID(), ""]))] : []),
          ],
        });
        state.cursor = seq;
        log.log(`[labels] ${source.did} flushed ${kept}/${batch.length} labels, cursor=${seq}`);
      } catch (err) {
        buffer.unshift(...batch);
        throw err;
      }
    });
    flushPending = work;
    return work;
  };

  const batchSize = pumpOpts.batchSize ?? DEFAULT_BATCH_SIZE;
  const flushInterval = pumpOpts.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS;
  const flushFailed = (err: unknown) => {
    log.error(`[labels] ${source.did} flush failed (${buffer.length} buffered): ${err}`);
  };
  const flushTimer = setInterval(() => {
    flush().catch(flushFailed);
  }, flushInterval);

  const cleanup = () => {
    closing = true;
    clearInterval(flushTimer);
    try {
      ws.close();
    } catch {
      /* already closed */
    }
  };

  // External abort (persistent mode) — close socket gracefully.
  const abortHandler = () => {
    cleanup();
    flush().then(resolveDone, rejectDone);
  };
  pumpOpts.signal?.addEventListener("abort", abortHandler, { once: true });

  // Cron-mode time budget — close socket gracefully when reached.
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  if (Number.isFinite(timeoutMs)) {
    deadlineTimer = setTimeout(() => {
      log.log(`[labels] ${source.did} cycle deadline reached, closing`);
      // A timed-out handshake is not a quiet subscription. Check before close changes readyState.
      if (ws.readyState === 0) failed = true;
      cleanup();
      flush().then(resolveDone, rejectDone);
    }, Math.max(0, deadline - Date.now()));
  }

  ws.addEventListener("error", (ev) => {
    failed = true;
    cleanup();
    if (deadlineTimer) clearTimeout(deadlineTimer);
    pumpOpts.signal?.removeEventListener("abort", abortHandler);
    const error = new Error(`WebSocket error: ${(ev as ErrorEvent)?.message ?? "unknown"}`);
    flush().then(() => rejectDone(error), rejectDone);
  });

  ws.addEventListener("close", (event) => {
    if (event.wasClean === false) failed = true;
    if (deadlineTimer) clearTimeout(deadlineTimer);
    pumpOpts.signal?.removeEventListener("abort", abortHandler);
    clearInterval(flushTimer);
    flush().then(resolveDone, rejectDone);
  });

  ws.addEventListener("message", (ev) => {
    if (outdated || failed || closing) return;
    let bytes: Uint8Array;
    if (ev.data instanceof ArrayBuffer) {
      bytes = new Uint8Array(ev.data);
    } else if (ev.data instanceof Uint8Array) {
      bytes = ev.data;
    } else {
      // Binary-only protocol — text frames shouldn't arrive.
      return;
    }
    const frame = decodeFrame(bytes);
    if (!frame) {
      if (pumpOpts.anchor !== undefined) { failed = true; cleanup(); }
      return;
    }

    if (frame.t === "#labels") {
      const seq = Number(frame.payload?.seq ?? 0);
      if (pumpOpts.anchor !== undefined && (!Number.isSafeInteger(seq) || seq <= 0 || !Array.isArray(frame.payload?.labels))) {
        failed = true;
        cleanup();
        return;
      }
      const rawLabels = Array.isArray(frame.payload?.labels) ? frame.payload.labels : [];
      for (const raw of rawLabels) {
        const lab = normalizeLabel(raw, source.did);
        if (!lab || (source.scope === "accounts" && !lab.uri.startsWith("did:"))) continue;
        if (!(minCts !== null && Date.parse(lab.cts) < minCts)) buffer.push(lab);
      }
      if (Number.isFinite(seq) && seq > highestSeq) highestSeq = seq;
      if (pumpOpts.anchor && highestSeq > 0) {
        cleanup();
        flush().then(resolveDone, rejectDone);
      } else if (buffer.length >= batchSize * MAX_BUFFERED_BATCHES) {
        // Flushes keep failing: stop reading. The cursor was not advanced past
        // unflushed labels, so the next connection replays them.
        log.error(`[labels] ${source.did} buffer limit reached; closing to retry from cursor`);
        cleanup();
      } else if (buffer.length >= batchSize) {
        flush().catch(flushFailed);
      }
    } else if (frame.t === "#info" || (frame.op === -1 && frame.payload.error === "OutdatedCursor")) {
      const name = String(frame.payload?.name ?? frame.payload.error ?? "");
      log.log(`[labels] ${source.did} info: ${name}`);
      if (name === "OutdatedCursor") {
        outdated = true;
        // A tip probe supplied no cursor. There is nothing to invalidate and
        // it must not replace cron's quiet-start marker with recovery state.
        if (pumpOpts.anchor && startCursor === null) {
          cleanup();
          resolveDone();
          return;
        }
        // Serialize the reset with close-time flushes. Never rewind a newer
        // checkpoint committed by another worker while this socket was open.
        flushPending = flush().then(async () => {
          await db.batch([
            db.prepare(`INSERT INTO labeler_cursors (did, cursor) VALUES (?, 0)
              ON CONFLICT(did) DO UPDATE SET cursor = 0 WHERE labeler_cursors.cursor = ?`)
              .bind(source.did, state.cursor),
            // If another worker advanced the cursor, preserve its replay cutoff too.
            ...(liveOnly ? [db.prepare(`INSERT INTO _contrail_meta (key, value)
              SELECT ?, 'recover' FROM labeler_cursors WHERE did = ? AND cursor = 0
              ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
              .bind(sinceKey, source.did)] : []),
          ]);
          highestSeq = state.cursor = 0;
          if (liveOnly) log.warn(`[labels] ${source.did} cursor expired; rejoining live, labels may have been missed`);
        });
        flushPending.then(cleanup, rejectDone);
      }
    } else if (frame.op === -1) {
      failed = true;
      log.warn(`[labels] ${source.did} error frame: ${JSON.stringify(frame.payload)}`);
      cleanup();
    }
  });

  // Workers WebSocket doesn't always emit `open`; just await `done` directly.
  try {
    await done;
    if (!pumpOpts.anchor && liveOnly && startCursor === null && !state.cursor && !recovering && !outdated && !failed && !pumpOpts.signal?.aborted) {
      await db.prepare("UPDATE _contrail_meta SET value = ? WHERE key = ? AND value = 'connecting'")
        .bind(String(started), sinceKey).run();
    }
    return !outdated && !failed && (!liveOnly || state.cursor > 0);
  } finally {
    cleanup();
    if (deadlineTimer) clearTimeout(deadlineTimer);
    pumpOpts.signal?.removeEventListener("abort", abortHandler);
  }
}

function buildWsUrl(httpEndpoint: string, cursor: number | null): string {
  const u = new URL("/xrpc/com.atproto.label.subscribeLabels", httpEndpoint);
  // wss:// for HTTPS endpoints — the protocol on the labeler service is
  // expected to be HTTPS already (validated at resolution time).
  u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
  if (cursor !== null) u.searchParams.set("cursor", String(cursor));
  return u.toString();
}

interface DecodedFrame {
  op: number;
  t: string | undefined;
  payload: Record<string, unknown>;
}

/** Decode an atproto subscription frame: two consecutive CBOR objects.
 *  Header `{ op, t? }`, payload — shape depends on `t`. Returns null on
 *  decode failure or non-object frames. */
function decodeFrame(bytes: Uint8Array): DecodedFrame | null {
  try {
    const [header, rest] = decodeFirst(bytes);
    if (!header || typeof header !== "object") return null;
    const op = typeof (header as { op?: number }).op === "number" ? (header as { op: number }).op : 1;
    const t = typeof (header as { t?: string }).t === "string" ? (header as { t: string }).t : undefined;
    const [payload] = decodeFirst(rest);
    if (!payload || typeof payload !== "object") return null;
    return { op, t, payload: payload as Record<string, unknown> };
  } catch {
    return null;
  }
}

/** Coerce a wire `Label` object into our `IncomingLabel` shape. Returns
 *  null when required fields are missing — we'd rather skip a row than
 *  insert one with placeholder values. */
function normalizeLabel(raw: unknown, expectedSrc: string): IncomingLabel | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const src = typeof r.src === "string" ? r.src : null;
  const uri = typeof r.uri === "string" ? r.uri : null;
  const val = typeof r.val === "string" ? r.val : null;
  const cts = typeof r.cts === "string" ? r.cts : null;
  if (!src || !uri || !val || !cts) return null;
  // A labeler shouldn't emit labels under a different `src` than its own
  // DID — drop them rather than poison our table with cross-issuer rows.
  if (src !== expectedSrc) return null;
  return {
    src,
    uri,
    val,
    cts,
    cid: typeof r.cid === "string" ? r.cid : undefined,
    neg: r.neg === true,
    exp: typeof r.exp === "string" ? r.exp : undefined,
    sig: r.sig instanceof Uint8Array ? r.sig : undefined,
  };
}
