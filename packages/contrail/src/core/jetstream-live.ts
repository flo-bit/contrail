import {
  Jetstream,
  websocketTransport,
  type CollectionFilter,
  type LiveOpts,
  type LiveTransport,
  type RawEvent,
  type RawRecordJson,
} from "@bsky/jetstream";

/** Jetstream v2 reserves values at and above this boundary for legacy
 * unix-microsecond timestamp cursors. Real v2 seq cursors stay below it. */
export const JETSTREAM_V2_SEQ_THRESHOLD = 1_000_000_000_000_000;

/** A timestamp bridge intentionally starts slightly before the prior v1
 * position. V1 and v2 are separate instances with separate witness clocks;
 * ordinary source ordering makes the overlap idempotent. */
export const JETSTREAM_V1_BRIDGE_OVERLAP_US = 10_000_000;

export class JetstreamLiveHistoryExpiredError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "JetstreamLiveHistoryExpiredError";
  }
}

/** The service does not have our position where we left it. */
export class JetstreamPositionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "JetstreamPositionError";
  }
}

export function isJetstreamTimestampCursor(cursor: number): boolean {
  return cursor >= JETSTREAM_V2_SEQ_THRESHOLD;
}

export function advanceJetstreamCursor(
  current: number | null,
  observedSeq: number,
): number {
  if (
    !Number.isSafeInteger(observedSeq) ||
    observedSeq < 0 ||
    observedSeq >= JETSTREAM_V2_SEQ_THRESHOLD
  ) {
    throw new TypeError("Jetstream seq must be in the v2 sequence domain");
  }
  if (current === null || isJetstreamTimestampCursor(current)) {
    return observedSeq;
  }
  return Math.max(current, observedSeq);
}

/** Preserve all six microsecond digits from Jetstream's RFC 3339 display time;
 * Date.parse alone truncates the final three digits. */
export function jetstreamDatetimeToMicroseconds(value: string): number {
  const match = /^(.*?)(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})$/.exec(value);
  if (!match) throw new TypeError(`Invalid Jetstream datetime: ${value}`);
  const wholeMilliseconds = Date.parse(`${match[1]}${match[3]}`);
  if (!Number.isFinite(wholeMilliseconds)) {
    throw new TypeError(`Invalid Jetstream datetime: ${value}`);
  }
  const fractionUs = Number((match[2] ?? "").slice(0, 6).padEnd(6, "0"));
  const result = wholeMilliseconds * 1_000 + fractionUs;
  if (!Number.isSafeInteger(result)) {
    throw new TypeError(`Jetstream datetime is outside the safe range: ${value}`);
  }
  return result;
}

/** As above, but refuses dates that do not exist, which `Date.parse` moves into
 * the next month. For times that decide where to resume or what is newer. */
export function strictDatetimeToMicroseconds(value: string): number {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.exec(value);
  const [year, month, day, hour, minute, second] = (match ?? []).slice(1).map(Number);
  if (
    !match ||
    month! < 1 || month! > 12 ||
    day! < 1 || day! > new Date(Date.UTC(year!, month!, 0)).getUTCDate() ||
    hour! > 23 || minute! > 59 || second! > 59
  ) {
    throw new TypeError(`Invalid Jetstream datetime: ${value}`);
  }
  return jetstreamDatetimeToMicroseconds(value);
}

/** `time_us` is the service's display time, which an operator import can
 * override. `witnessed_us` is the wire `witnessedAt`: when this instance saw
 * the event, the only value a timestamp cursor resolves against. It is absent
 * when the service did not send a usable one, never substituted. */
export type JetstreamLiveEvent =
  | {
      kind: "commit";
      did: string;
      seq: number;
      time_us: number;
      witnessed_us?: number;
      commit:
        | {
            operation: "create" | "update";
            rev: string;
            collection: string;
            rkey: string;
            cid: string;
            record: unknown;
          }
        | {
            operation: "delete";
            rev: string;
            collection: string;
            rkey: string;
          };
    }
  | {
      kind: "identity";
      did: string;
      seq: number;
      time_us: number;
      witnessed_us?: number;
      identity: { did: string; handle?: string; time?: string };
    }
  | {
      kind: "account";
      did: string;
      seq: number;
      time_us: number;
      witnessed_us?: number;
      account: {
        did: string;
        active: boolean;
        status?: string;
        time?: string;
      };
    }
  | {
      kind: "sync";
      did: string;
      seq: number;
      time_us: number;
      witnessed_us?: number;
      sync: { did: string; rev: string; time?: string };
    };

const SUBSCRIBE_EVENTS_NSID = "network.bsky.jetstream.subscribeEvents";
/** For answers a working service gives at once. `fetch` has no timeout of its
 * own on some runtimes, and five minutes on Node. */
const ANSWER_TIMEOUT_MS = 10_000;

/** Run `work` with a signal that ends after the time limit or with `parent`.
 * Does not wait for work that ignores it. */
async function withTimeout<T>(
  what: string,
  parent: AbortSignal | undefined,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const limit = new AbortController();
  let end!: (error: unknown) => void;
  const ended = new Promise<never>((_, reject) => (end = reject));
  const timer = setTimeout(
    () => end(new Error(`${what} timed out after ${ANSWER_TIMEOUT_MS} ms`)),
    ANSWER_TIMEOUT_MS,
  );
  const onAbort = () => end(parent!.reason);
  if (parent?.aborted) onAbort();
  else parent?.addEventListener("abort", onAbort, { once: true });
  const running = work(limit.signal);
  running.catch(() => {});
  try {
    return await Promise.race([running, ended]);
  } finally {
    clearTimeout(timer);
    parent?.removeEventListener("abort", onAbort);
    limit.abort();
  }
}

/** A normal HTTP request reaches the same pre-upgrade validation as a
 * WebSocket dial. Hosted v2 services return 426 for an accepted cursor and a
 * structured 400 CursorTooOld before checking Upgrade. Unlike browser
 * WebSockets, fetch exposes that status and body in Workers and browsers. */
async function assertSeqCursorAvailable(options: {
  service: string;
  cursor: number;
  fetchImpl: typeof fetch;
  signal?: AbortSignal;
}): Promise<void> {
  const service = new URL(options.service);
  if (service.protocol === "ws:") service.protocol = "http:";
  if (service.protocol === "wss:") service.protocol = "https:";
  const url = new URL(`/xrpc/${SUBSCRIBE_EVENTS_NSID}`, service.origin);
  url.searchParams.set("cursor", String(options.cursor));
  // Keep this probe independent of a deployment's collection count. Cursor
  // validation is source-global; one valid kind is enough to reach it.
  url.searchParams.set("kinds", "commit");

  const [response, body] = await withTimeout(
    `Jetstream live cursor preflight of ${service.origin}`,
    options.signal,
    async (signal) => {
      const answer = await options.fetchImpl.call(globalThis, url, {
        cache: "no-store",
        // Workerd does not implement `redirect: "error"`. Manual redirects remain
        // fail-closed because only the expected 426 response is accepted below.
        redirect: "manual",
        signal,
      });
      return [answer, (await answer.text()).slice(0, 2_000)] as const;
    },
  );
  let errorName: unknown;
  let message: unknown;
  try {
    const parsed = JSON.parse(body) as { error?: unknown; message?: unknown };
    errorName = parsed.error;
    message = parsed.message;
  } catch {
    // Valid cursors return a plain-text 426 because this probe is deliberately
    // not a WebSocket upgrade.
  }

  if (
    response.status === 400 &&
    (errorName === "CursorTooOld" || /cursor too old/i.test(body))
  ) {
    throw new JetstreamLiveHistoryExpiredError(
      `Jetstream seq cursor is older than the live retention window${typeof message === "string" ? `: ${message}` : ""}`,
    );
  }
  if (response.status !== 426) {
    throw new Error(
      `Jetstream live cursor preflight failed (${response.status})${body ? `: ${body}` : ""}`,
    );
  }
}

/** Bound on how far ahead of this host's clock a witnessed time may be. */
const MAX_WITNESSED_AHEAD_US = 5 * 60 * 1_000_000;

function parseWitnessedAt(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  let us: number;
  try {
    us = strictDatetimeToMicroseconds(value);
  } catch {
    return undefined;
  }
  return us >= JETSTREAM_V2_SEQ_THRESHOLD &&
    us <= Date.now() * 1_000 + MAX_WITNESSED_AHEAD_US
    ? us
    : undefined;
}

/** The two envelope fields the official client does not pass on. */
interface WireEnvelope {
  seq: number;
  witnessedUs?: number;
}

const frameDecoder = new TextDecoder();

function readWireEnvelope(frame: Uint8Array | string): WireEnvelope | null {
  try {
    const payload = JSON.parse(
      typeof frame === "string" ? frame : frameDecoder.decode(frame),
    )?.payload;
    if (!Number.isSafeInteger(payload?.seq)) return null;
    const witnessedUs = parseWitnessedAt(payload.witnessedAt);
    return {
      seq: payload.seq,
      ...(witnessedUs === undefined ? {} : { witnessedUs }),
    };
  } catch {
    // The client reports malformed frames itself.
    return null;
  }
}

function isFutureCursorFrame(frame: Uint8Array | string): boolean {
  try {
    const payload = JSON.parse(
      typeof frame === "string" ? frame : frameDecoder.decode(frame),
    )?.payload;
    return payload?.$type === `${SUBSCRIBE_EVENTS_NSID}#info` && payload.name === "FutureCursor";
  } catch {
    return false;
  }
}

/** Whether the service still has the event we left at: asked for its seq
 * without a collection filter, it must send that event first. */
async function holdsEvent(options: {
  service: string;
  expected: { seq: number; witnessedUs: number };
  transport: LiveTransport;
  signal?: AbortSignal;
}): Promise<boolean> {
  const url = new URL(`/xrpc/${SUBSCRIBE_EVENTS_NSID}`, options.service);
  url.protocol = /^(https|wss):$/.test(url.protocol) ? "wss:" : "ws:";
  url.searchParams.set("cursor", String(options.expected.seq));
  for (const kind of ["commit", "identity", "account"]) url.searchParams.append("kinds", kind);
  return withTimeout(`Reading seq ${options.expected.seq} of ${options.service}`, options.signal, (signal) =>
    // Settled by hand: leaving the loop first waits for the closing handshake.
    new Promise<boolean>((resolve, reject) => {
      void (async () => {
        for await (const frame of options.transport.stream(() => url.toString(), signal)) {
          if (isFutureCursorFrame(frame)) return resolve(false);
          const first = readWireEnvelope(frame);
          if (!first) continue;
          return resolve(
            first.seq === options.expected.seq &&
              first.witnessedUs === options.expected.witnessedUs,
          );
        }
        throw new Error(`${options.service} closed before sending an event`);
      })().catch(reject);
    }),
  );
}

/** Show each raw frame to `onFrame` before the client decodes it.
 * `@bsky/jetstream` 1.0 drops `witnessedAt`, and drops frames at or below the
 * resume seq without a word. Its transport option is the supported place to
 * see both. */
function tapTransport(
  transport: LiveTransport,
  onFrame: (frame: Uint8Array | string) => void | Promise<void>,
): LiveTransport {
  return {
    async *stream(getUrl, signal, streamOptions) {
      for await (const frame of transport.stream(getUrl, signal, streamOptions)) {
        const pending = onFrame(frame);
        if (pending) await pending;
        yield frame;
      }
    },
  };
}

function normalizeLiveEvent(
  event: RawEvent<RawRecordJson>,
  witnessedUs?: number,
): JetstreamLiveEvent {
  const base = {
    did: event.did,
    seq: event.seq,
    time_us: jetstreamDatetimeToMicroseconds(event.time),
    ...(witnessedUs === undefined ? {} : { witnessed_us: witnessedUs }),
  };
  if (event.kind === "commit") {
    const commit = event.commit;
    return commit.operation === "delete"
      ? {
          ...base,
          kind: "commit",
          commit: {
            operation: "delete",
            rev: commit.rev,
            collection: commit.collection,
            rkey: commit.rkey,
          },
        }
      : {
          ...base,
          kind: "commit",
          commit: {
            operation: commit.operation,
            rev: commit.rev,
            collection: commit.collection,
            rkey: commit.rkey,
            cid: commit.cid,
            record: commit.record,
          },
        };
  }
  if (event.kind === "identity") {
    return { ...base, kind: "identity", identity: event.identity };
  }
  if (event.kind === "account") {
    return { ...base, kind: "account", account: event.account };
  }
  return { ...base, kind: "sync", sync: event.sync };
}

export interface JetstreamLiveSubscriptionOptions {
  /** One pinned Jetstream v2 service. Seq cursors are instance-local. */
  url: string;
  cursor?: number;
  wantedCollections?: string[];
  /** Default: every kind with projection semantics. */
  kinds?: Array<"commit" | "identity" | "account">;
  signal?: AbortSignal;
  /** Fail with `JetstreamPositionError` before the first event when the service
   * does not start where asked. With an event, the service must still have it
   * under the same seq and witnessed time: a host name pointed at another
   * instance does not. It may be older than the cursor, and the filter may no
   * longer select it. With "timestamp", the first event must have been witnessed
   * at or after the cursor. */
  verify?: { seq: number; witnessedUs: number } | "timestamp";
  /** Override fetch or the live transport for tests/custom runtimes. */
  fetchImpl?: typeof fetch;
  liveTransport?: LiveTransport;
  onConnectionOpen?: () => void;
  onConnectionClose?: (event: { code?: number; reason?: string }) => void;
  onConnectionError?: (event: { error: unknown }) => void;
  onInfo?: (info: { name: string; message?: string }) => void;
}

/** Thin live-only adapter over the official v2 client. It deliberately does not
 * use snapshot/replay yet; Contrail's existing PDS/Alluvium paths still own
 * historical acquisition. */
export class JetstreamLiveSubscription
  implements AsyncIterable<JetstreamLiveEvent>
{
  readonly #options: JetstreamLiveSubscriptionOptions;
  readonly #wireCursor: number;
  cursor: number;

  constructor(options: JetstreamLiveSubscriptionOptions) {
    this.#options = options;
    const initial =
      options.cursor ??
      Math.max(0, Date.now() * 1_000 - JETSTREAM_V1_BRIDGE_OVERLAP_US);
    if (!Number.isSafeInteger(initial) || initial < 0) {
      throw new TypeError("Jetstream cursor must be a non-negative safe integer");
    }
    this.cursor = initial;
    this.#wireCursor = isJetstreamTimestampCursor(initial)
      ? Math.max(0, initial - JETSTREAM_V1_BRIDGE_OVERLAP_US)
      : initial;
  }

  async *[Symbol.asyncIterator](): AsyncIterator<JetstreamLiveEvent> {
    const options = this.#options;
    const client = new Jetstream(options.url);
    const cursor = { load: async () => this.#wireCursor, async save() {} };
    const transport =
      options.liveTransport ??
      websocketTransport({
        // Browser WebSockets hide HTTP handshake status. Let the enclosing
        // ingestion loop reconnect from its durable cursor instead of allowing
        // ws-client to retry an unclassifiable stale cursor forever.
        shouldReconnect: false,
        onConnect: () => options.onConnectionOpen?.(),
        onClose: (detail) =>
          options.onConnectionClose?.({
            code: detail.code,
            reason: detail.reason,
          }),
        onError: (error) => options.onConnectionError?.({ error }),
      });

    // The client decodes and yields one frame before it pulls the next, so one
    // slot is enough. The seq check keeps a skipped frame from lending its time.
    let envelope: WireEnvelope | null = null;
    let verify = options.verify;
    const lost = (detail: string) =>
      new JetstreamPositionError(
        `${options.url} does not continue at cursor ${this.#wireCursor}; ${detail}`,
      );
    const checkHeld = async (expected: { seq: number; witnessedUs: number }) => {
      const held = await holdsEvent({
        service: options.url,
        expected,
        transport,
        signal: options.signal,
      });
      if (!held) throw lost(`it does not have the event we saw at seq ${expected.seq}`);
    };
    const verifyStart = async (wire: WireEnvelope) => {
      const expected = verify;
      verify = undefined;
      if (expected === undefined) return;
      if (expected === "timestamp") {
        if (wire.witnessedUs !== undefined && wire.witnessedUs >= this.#wireCursor) return;
      } else if (wire.seq > expected.seq) {
        // Also what a healthy service does once the filter excludes that event.
        return checkHeld(expected);
      } else if (wire.seq === expected.seq && wire.witnessedUs === expected.witnessedUs) {
        return;
      }
      throw lost(
        `it started at seq ${wire.seq}${wire.witnessedUs === undefined ? " without a witnessedAt" : ""}`,
      );
    };
    const liveOptions: LiveOpts & { raw: true } = {
      raw: true,
      cursor,
      collections: options.wantedCollections as CollectionFilter[] | undefined,
      // Account lifecycle is enforced by both scheduled and persistent ingest.
      // Sync events still have no projection semantics here.
      kinds: options.kinds ?? ["commit", "identity", "account"],
      signal: options.signal,
      liveTransport: tapTransport(transport, (frame) => {
        envelope = readWireEnvelope(frame);
        if (envelope && verify) return verifyStart(envelope);
      }),
      onError: (error) => options.onConnectionError?.({ error }),
      onInfo: (info) => {
        if (info.name === "OutdatedCursor") {
          throw new JetstreamLiveHistoryExpiredError(
            `Jetstream timestamp cursor is older than the live retention window${info.message ? `: ${info.message}` : ""}`,
          );
        }
        // An instance never says this about a seq it assigned. It would go on
        // from its tip, and everything in between would be lost.
        if (
          info.name === "FutureCursor" &&
          (options.verify || !isJetstreamTimestampCursor(this.#wireCursor))
        ) {
          throw new JetstreamPositionError(
            `${options.url} has not reached cursor ${this.#wireCursor}` +
              (info.message ? `: ${info.message}` : ""),
          );
        }
        options.onInfo?.(info);
      },
    };
    let preflightComplete = false;
    try {
      if (!isJetstreamTimestampCursor(this.#wireCursor)) {
        await assertSeqCursorAvailable({
          service: options.url,
          cursor: this.#wireCursor,
          fetchImpl: options.fetchImpl ?? fetch,
          signal: options.signal,
        });
        // The last event with a witnessed time is older than the cursor.
        if (verify && verify !== "timestamp" && verify.seq !== this.#wireCursor) {
          const expected = verify;
          verify = undefined;
          await assertSeqCursorAvailable({
            service: options.url,
            cursor: expected.seq,
            fetchImpl: options.fetchImpl ?? fetch,
            signal: options.signal,
          });
          await checkHeld(expected);
        }
      }
      preflightComplete = true;
      for await (const event of client.live(liveOptions)) {
        this.cursor = advanceJetstreamCursor(this.cursor, event.seq);
        const wire = envelope as WireEnvelope | null;
        yield normalizeLiveEvent(
          event,
          wire?.seq === event.seq ? wire.witnessedUs : undefined,
        );
      }
    } catch (error) {
      if (
        error instanceof JetstreamLiveHistoryExpiredError ||
        error instanceof JetstreamPositionError
      ) {
        throw error;
      }
      // Close the race where a cursor crosses the retention floor between the
      // initial HTTP probe and a browser WebSocket handshake. A second probe
      // can promote the otherwise opaque SocketError to the fatal typed error.
      if (
        preflightComplete &&
        !isJetstreamTimestampCursor(this.cursor) &&
        !options.signal?.aborted
      ) {
        try {
          await assertSeqCursorAvailable({
            service: options.url,
            cursor: this.cursor,
            fetchImpl: options.fetchImpl ?? fetch,
            signal: options.signal,
          });
        } catch (probeError) {
          if (probeError instanceof JetstreamLiveHistoryExpiredError) {
            throw probeError;
          }
        }
      }
      throw error;
    }
  }
}
