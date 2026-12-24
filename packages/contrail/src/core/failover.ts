import {
  JetstreamLiveSubscription,
  isJetstreamTimestampCursor,
} from "./jetstream-live";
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

/** Whether `service` has events newer than `sinceUs`, by its own clock and by
 * the time they happened. A quiet network answers no on every service, which
 * is what tells it from a stalled one. */
async function hasNewerEvents(
  config: ContrailConfig,
  service: string,
  sinceUs: number,
  signal?: AbortSignal,
): Promise<boolean> {
  const abort = new AbortController();
  const stop = () => abort.abort();
  const timer = setTimeout(stop, PROBE_MS);
  signal?.addEventListener("abort", stop, { once: true });
  const behind: number[] = [];
  let newer = false;
  const read = async () => {
    const events = new JetstreamLiveSubscription({
      url: service,
      cursor: sinceUs,
      wantedCollections: getCollectionNsids(config),
      verify: "timestamp",
      signal: abort.signal,
    });
    for await (const event of events) {
      const upstreamUs = upstreamTimeUs(event);
      if (event.witnessed_us === undefined || upstreamUs === null) continue;
      behind.push(upstreamUs - event.witnessed_us);
      if (Math.min(upstreamUs, event.witnessed_us) > sinceUs) newer = true;
      if (behind.length >= PROBE_EVENTS) return;
    }
  };
  try {
    // A socket that never opens must not hold the caller past the probe time.
    await Promise.race([
      read(),
      new Promise<void>((resolve) =>
        abort.signal.addEventListener("abort", () => resolve(), { once: true }),
      ),
    ]);
  } catch {
    // Judged by what arrived before the failure, if anything.
    if (!abort.signal.aborted) return false;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
    stop();
  }
  behind.sort((a, b) => a - b);
  return newer && behind[behind.length >> 1]! <= MAX_CLOCK_BEHIND_US;
}

/** Find a service that can take over, once no progress was saved for a while.
 *
 * The durable position is only read here. The returned session changes the
 * namespace with its first checkpoint, so an attempt that delivers nothing
 * leaves everything as it was. The current service comes last: its host name
 * may have been pointed at another instance, or its instance renumbered. */
export async function findTakeover(
  config: ContrailConfig,
  services: string[],
  position: LivePosition,
  options: {
    /** The current service is connected but silent. */
    silent: boolean;
    reason: string;
    log: Logger;
    signal?: AbortSignal;
  },
): Promise<LiveSession | null> {
  const { cursor } = position;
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
  if (options.silent && !fromTime && position.witnessedSeq !== cursor) return null;
  const sinceUs = witnessedUs + FAILOVER_OVERLAP_US;
  if (sinceUs >= Date.now() * 1_000) return null;

  const others = services.filter((service) => service !== position.service);
  for (const service of [...others, position.service]) {
    if (options.signal?.aborted) return null;
    if (!(await hasNewerEvents(config, service, sinceUs, options.signal))) continue;
    options.log.warn(
      `[ingest] leaving the position of ${position.service} (${options.reason}); ` +
        `continuing at ${service} by time`,
    );
    return {
      service,
      cursor: portableUs - FAILOVER_OVERLAP_US,
      verify: "timestamp",
      fence: {
        namespace: crypto.randomUUID().slice(0, 8),
        replaces: { namespace: position.namespace, cursor, service },
      },
    };
  }
  return null;
}
