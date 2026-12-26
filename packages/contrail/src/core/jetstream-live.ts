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
  parent?.throwIfAborted();
  const limit = new AbortController();
  let end!: (error: unknown) => void;
  const ended = new Promise<never>((_, reject) => (end = reject));
  const timer = setTimeout(
    () => end(new Error(`${what} timed out after ${ANSWER_TIMEOUT_MS} ms`)),
    ANSWER_TIMEOUT_MS,
  );
  const onAbort = () => end(parent!.reason);
  parent?.addEventListener("abort", onAbort, { once: true });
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
const eventTypes = new Set(["commit", "identity", "account", "sync"].map((kind) => `${SUBSCRIBE_EVENTS_NSID}#${kind}`));

function readWireEnvelope(frame: Uint8Array | string): WireEnvelope | null {
  const message = JSON.parse(typeof frame === "string" ? frame : frameDecoder.decode(frame));
  // The client reports error frames via onError, but silently skips unknown
  // envelopes. Neither can stand in for the inclusive proof or a data frame.
  if (message?.$type === "error") return null;
  const payload = message?.payload;
  if (message?.$type !== "message") throw new Error("Unrecognized Jetstream envelope");
  if (payload?.$type === `${SUBSCRIBE_EVENTS_NSID}#info`) return null;
  if (!eventTypes.has(payload?.$type) || !Number.isSafeInteger(payload?.seq)) {
    throw new Error("Unrecognized Jetstream event or sequence");
  }
  const witnessedUs = parseWitnessedAt(payload.witnessedAt);
  return { seq: payload.seq, ...(witnessedUs === undefined ? {} : { witnessedUs }) };
}

/** Show each raw frame to `onFrame` before the client decodes it.
 * `@bsky/jetstream` 1.0 drops `witnessedAt`, and drops frames at or below the
 * resume seq without a word. Its transport option is the supported place to
 * see both. */
function tapTransport(
  transport: LiveTransport,
  onFrame: (frame: Uint8Array | string) => void,
  wireCursor: number,
): LiveTransport {
  return {
    async *stream(getUrl, signal, streamOptions) {
      // The client sends its dedup floor, which is lower with `includeStart`.
      const getStartUrl = () => {
        const url = new URL(getUrl());
        url.searchParams.set("cursor", String(wireCursor));
        return url.toString();
      };
      for await (const frame of transport.stream(getStartUrl, signal, streamOptions)) {
        onFrame(frame);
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
   * does not start where asked. With an event, `cursor` is its seq, and this
   * very stream must send it again first with the same witnessed time: a host
   * name pointed at another instance does not. With "timestamp", the first event
   * must have been witnessed at or after the cursor. */
  verify?: { seq: number; witnessedUs: number } | "timestamp";
  /** Only for finding candidate commits, never for a continuity read. */
  allowArchiveFloor?: boolean;
  /** Count even frames the client filters out during a bounded search. */
  onFrame?: () => void;
  /** Also yield the event at `cursor`, which the client drops as already seen. */
  includeStart?: boolean;
  /** Collection of the event to verify, in case the filter no longer has it. */
  verifyCollection?: string;
  /** Override fetch or the live transport for tests/custom runtimes. */
  fetchImpl?: typeof fetch;
  liveTransport?: LiveTransport;
  onConnectionOpen?: () => void;
  /** The inclusive proof may be consumed by the wire cursor, not yielded. */
  onVerified?: () => void;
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
    const floor = options.includeStart ? this.#wireCursor - 1 : this.#wireCursor;
    const cursor = { load: async () => floor, async save() {} };
    let transportFailure: unknown;
    // Bound a WebSocket upgrade separately from the cursor preflight. Once
    // connected, an open socket with no new events is not a failed dial.
    const handshake = new AbortController();
    let opening: ReturnType<typeof setTimeout> | undefined;
    const transport =
      options.liveTransport ??
      websocketTransport({
        // Browser WebSockets hide HTTP handshake status. Let the enclosing
        // ingestion loop reconnect from its durable cursor instead of allowing
        // ws-client to retry an unclassifiable stale cursor forever.
        shouldReconnect: false,
        onConnect: () => {
          clearTimeout(opening);
          options.onConnectionOpen?.();
        },
        onClose: (detail) =>
          options.onConnectionClose?.({
            code: detail.code,
            reason: detail.reason,
          }),
        // Socket callbacks can run outside the iterator. Stop in the iterator
        // rather than throwing an uncaught exception from such a callback.
        onError: (error) => {
          transportFailure ??= error ?? new Error("Jetstream transport failed");
          options.onConnectionError?.({ error });
        },
      });

    // The client decodes and yields one frame before it pulls the next, so one
    // slot is enough. The seq check keeps a skipped frame from lending its time.
    let envelope: WireEnvelope | null = null;
    let verify = options.verify;
    const lost = (detail: string) =>
      new JetstreamPositionError(
        `${options.url} does not continue at cursor ${this.#wireCursor}; ${detail}`,
      );
    const wanted = options.wantedCollections;
    const extra =
      wanted?.length && wanted.length < 100 &&
      options.verifyCollection && !wanted.includes(options.verifyCollection)
        ? [options.verifyCollection]
        : [];
    const verifyStart = (wire: WireEnvelope) => {
      const expected = verify;
      verify = undefined;
      if (expected === undefined) return;
      if (expected === "timestamp") {
        if (wire.witnessedUs !== undefined && wire.witnessedUs >= this.#wireCursor) return;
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
      collections: (wanted && [...wanted, ...extra]) as CollectionFilter[] | undefined,
      // Account lifecycle is enforced by both scheduled and persistent ingest.
      // Sync events still have no projection semantics here.
      kinds: options.kinds ?? ["commit", "identity", "account"],
      signal: options.signal ? AbortSignal.any([options.signal, handshake.signal]) : handshake.signal,
      liveTransport: tapTransport(transport, (frame) => {
        clearTimeout(opening);
        if (transportFailure !== undefined) throw transportFailure;
        options.onFrame?.();
        envelope = readWireEnvelope(frame);
        if (envelope && verify) {
          verifyStart(envelope);
          options.onVerified?.();
        }
      }, this.#wireCursor),
      // The installed decoder otherwise reports malformed and subscription
      // error frames and *continues*, even for the inclusive proof event.
      onError: (error) => {
        options.onConnectionError?.({ error });
        throw error;
      },
      onInfo: (info) => {
        if (info.name === "OutdatedCursor" && !options.allowArchiveFloor) {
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
      }
      preflightComplete = true;
      if (!options.liveTransport) {
        opening = setTimeout(() => handshake.abort(new Error("Jetstream WebSocket handshake timed out")), ANSWER_TIMEOUT_MS);
      }
      for await (const event of client.live(liveOptions)) {
        if (transportFailure !== undefined) throw transportFailure;
        this.cursor = advanceJetstreamCursor(this.cursor, event.seq);
        if (event.kind === "commit" && extra.includes(event.commit.collection)) continue;
        const wire = envelope as WireEnvelope | null;
        yield normalizeLiveEvent(
          event,
          wire?.seq === event.seq ? wire.witnessedUs : undefined,
        );
      }
      if (transportFailure !== undefined) throw transportFailure;
      handshake.signal.throwIfAborted();
    } catch (error) {
      clearTimeout(opening);
      handshake.signal.throwIfAborted();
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
    } finally {
      clearTimeout(opening);
    }
  }
}
