import {
  JETSTREAM_V1_BRIDGE_OVERLAP_US,
  JetstreamLiveHistoryExpiredError,
  JetstreamPositionError,
  JetstreamLiveSubscription,
  isJetstreamTimestampCursor,
} from "./jetstream-live";
import type { JetstreamLiveEvent } from "./jetstream-live";
import { upstreamTimeUs } from "./live-ingest";
import type { CursorFence, LivePosition } from "./db";
import type { ContrailConfig, Logger } from "./types";
import { getCollectionNsids } from "./types";

/** No progress saved for this long before another service is considered. */
export const FAILOVER_AFTER_MS = 2 * 60_000;
/** Replayed before the portable position on every change of namespace. */
export const FAILOVER_OVERLAP_US = 60 * 1_000_000;
/** A service whose clock is further behind than this is not used: resuming by
 * time there could skip events. Half the overlap, the rest covers delivery. */
const MAX_CLOCK_BEHIND_US = FAILOVER_OVERLAP_US / 2;
const PROBE_MS = 3_000;
const PROBE_EVENTS = 5;

/** One uninterrupted run in one seq namespace: where it reads, and what its
 * checkpoints must find in the database. */
export interface LiveSession {
  service: string;
  cursor: number | null;
  fence: CursorFence;
  /** Refuse a connection that does not start where it was asked to. */
  verify?: { seq: number; witnessedUs: number } | "timestamp";
}

/** Resume the durable service at its own seq. */
export function resumeSession(position: LivePosition, pooled: boolean): LiveSession {
  const { cursor, witnessedSeq, witnessedUs } = position;
  return {
    service: position.service,
    cursor,
    fence: { namespace: position.namespace },
    ...(pooled && cursor !== null && witnessedSeq === cursor && witnessedUs !== null
      ? { verify: { seq: cursor, witnessedUs } }
      : {}),
  };
}

export function progressOverdue(position: LivePosition): boolean {
  return Date.now() - (position.savedAt ?? 0) >= FAILOVER_AFTER_MS;
}

/** The service answered, but does not hold our position. */
export function isPositionLost(error: unknown): boolean {
  return (
    error instanceof JetstreamLiveHistoryExpiredError ||
    error instanceof JetstreamPositionError
  );
}

/** The client ended a connection that delivered nothing for a while. Matched by
 * message: the class is not exported to us and minifiers rename it. */
export function isIdleTimeout(error: unknown): boolean {
  return error instanceof Error && /idle timeout/i.test(error.message);
}

/** Read events from `cursor` until `done` says so. False when the service does
 * not start there, fails, or takes too long. */
async function probe(
  config: ContrailConfig,
  service: string,
  cursor: number,
  done: (event: JetstreamLiveEvent) => boolean,
  signal?: AbortSignal,
): Promise<boolean> {
  const abort = new AbortController();
  const stop = () => abort.abort();
  const timer = setTimeout(stop, PROBE_MS);
  signal?.addEventListener("abort", stop, { once: true });
  let found = false;
  const read = async () => {
    const events = new JetstreamLiveSubscription({
      url: service,
      cursor,
      wantedCollections: getCollectionNsids(config),
      verify: "timestamp",
      signal: abort.signal,
    });
    for await (const event of events) {
      if (!done(event)) continue;
      // Do not wait for the closing handshake, which leaving the loop does.
      found = true;
      stop();
      return;
    }
  };
  try {
    // A socket that never opens must not hold the caller past the probe time.
    const reading = read();
    reading.catch(() => {});
    await Promise.race([
      reading,
      new Promise<void>((resolve) =>
        abort.signal.addEventListener("abort", () => resolve(), { once: true }),
      ),
    ]);
  } catch {
    // Judged by what arrived before.
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
    stop();
  }
  return found;
}

/** Whether `service` has events between `sinceUs` and `untilUs`, by its own clock
 * and by the time they happened. A quiet network answers no on every service, which
 * is what tells it from a stalled one. */
async function hasNewerEvents(
  config: ContrailConfig,
  service: string,
  sinceUs: number,
  untilUs: number,
  signal?: AbortSignal,
): Promise<boolean> {
  const behind: number[] = [];
  let newer = false;
  await probe(
    config,
    service,
    // The subscription starts a timestamp cursor this much earlier. On a busy
    // stream the probe would then see nothing but events from before it.
    sinceUs + JETSTREAM_V1_BRIDGE_OVERLAP_US,
    (event) => {
      const upstreamUs = upstreamTimeUs(event);
      if (event.witnessed_us === undefined || upstreamUs === null) return false;
      behind.push(upstreamUs - event.witnessed_us);
      newer ||=
        Math.min(upstreamUs, event.witnessed_us) > sinceUs &&
        Math.max(upstreamUs, event.witnessed_us) <= untilUs;
      return newer && behind.length >= PROBE_EVENTS;
    },
    signal,
  );
  // Fewer events than asked for are judged as they are.
  behind.sort((a, b) => a - b);
  return newer && behind[behind.length >> 1]! <= MAX_CLOCK_BEHIND_US;
}

/** Find a service that can take over, once no progress was saved for a while.
 *
 * The durable position is only read here. The returned session changes the
 * namespace with its first checkpoint, so an attempt that delivers nothing
 * leaves everything as it was. The current service comes last, and only when it
 * answered without our position or stayed silent: its host name may have been
 * pointed at another instance. After a mere outage its own seq is still exact. */
export async function findTakeover(
  config: ContrailConfig,
  services: string[],
  position: LivePosition,
  options: {
    /** Why the current service made no progress; "silent" when connected. */
    failure: unknown;
    log: Logger;
    signal?: AbortSignal;
  },
): Promise<LiveSession | null> {
  const { cursor } = position;
  const { failure } = options;
  const silent = failure === "silent" || isIdleTimeout(failure);
  if (cursor === null || !progressOverdue(position)) return null;
  const fromTime = isJetstreamTimestampCursor(cursor);
  const witnessedUs = fromTime ? cursor : position.witnessedUs;
  const portableUs = fromTime ? cursor : position.portableUs;
  if (witnessedUs === null || portableUs === null) {
    options.log.warn(
      `[ingest] ${position.service} sent no witnessedAt, so its position cannot be taken to another service`,
    );
    return null;
  }
  // Silence can only be judged against the last event itself.
  if (silent && !fromTime && position.witnessedSeq !== cursor) return null;
  const sinceUs = witnessedUs + FAILOVER_OVERLAP_US;
  const resumeUs = portableUs - FAILOVER_OVERLAP_US;
  const nowUs = Date.now() * 1_000;
  // Against a silent service only events count that it had time to deliver. The
  // same event is found again by a later attempt, so nothing has to be saved.
  const untilUs = silent ? nowUs - FAILOVER_OVERLAP_US : Infinity;
  if (sinceUs >= Math.min(nowUs, untilUs)) return null;

  const others = services.filter((service) => service !== position.service);
  const candidates =
    silent || isPositionLost(failure) ? [...others, position.service] : others;
  for (const service of candidates) {
    if (options.signal?.aborted) return null;
    if (!(await hasNewerEvents(config, service, sinceUs, untilUs, options.signal))) continue;
    // It may still have lost, or never had, the range we are missing.
    if (!(await probe(config, service, resumeUs, () => true, options.signal))) continue;
    options.log.warn(
      `[ingest] leaving the position of ${position.service} (${failure}); ` +
        `continuing at ${service} by time`,
    );
    return {
      service,
      cursor: resumeUs,
      verify: "timestamp",
      fence: {
        namespace: crypto.randomUUID().slice(0, 8),
        replaces: { namespace: position.namespace, cursor, service },
      },
    };
  }
  return null;
}
