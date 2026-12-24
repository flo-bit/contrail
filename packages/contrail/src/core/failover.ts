import { parse as parseTid } from "@atcute/tid";
import {
  JETSTREAM_V1_BRIDGE_OVERLAP_US,
  JetstreamLiveHistoryExpiredError,
  JetstreamPositionError,
  JetstreamLiveSubscription,
  isJetstreamTimestampCursor,
  type JetstreamLiveEvent,
} from "./jetstream-live";
import {
  saveFailingSince,
  type CommitAnchor,
  type CursorFence,
  type LivePosition,
} from "./db";
import type { ContrailConfig, Database, Logger } from "./types";
import { getCollectionNsids } from "./types";

/** How long a service must have been failing before another one is used. */
export const FAILOVER_AFTER_MS = 2 * 60_000;
/** Replayed before the last commit both services have. Covers events the two
 * witnessed in a different order. */
export const FAILOVER_OVERLAP_US = 60 * 1_000_000;
/** How far back a shared commit is looked for, when the services' clocks or
 * delays differ by more than the overlap. */
const SEARCH_BACK_US = [10, 60, 6 * 60, 24 * 60].map((minutes) => minutes * 60_000_000);
const MAX_ORIGIN_AGE_US = 36 * 60 * 60_000_000;
const PROBE_MS = 3_000;

/** One uninterrupted run in one seq namespace: where it reads, and what its
 * checkpoints must find in the database. */
export interface LiveSession {
  service: string;
  cursor: number | null;
  fence: CursorFence;
  /** Refuse a connection that does not start where it was asked to. */
  verify?: { seq: number; witnessedUs: number } | "timestamp";
  /** Set when reading from the service failed, as opposed to the database. */
  sourceFailed?: boolean;
}

/** Resume the durable service at its own seq. With several services the
 * position must be one that can be checked and left again. With one it is only
 * checked after that service has rejected it (see `failingSince`). */
export function resumeSession(position: LivePosition, pooled: boolean): LiveSession {
  const { cursor, witnessedSeq, witnessedUs, service } = position;
  const session = { service, cursor, fence: { namespace: position.namespace } };
  if (!pooled) {
    // Without a check a rejected seq could be accepted later, at another event.
    const lostBefore = position.failingSince !== null && cursor !== null;
    return lostBefore && witnessedSeq !== null && witnessedUs !== null && !isJetstreamTimestampCursor(cursor)
      ? { ...session, verify: { seq: witnessedSeq, witnessedUs } }
      : session;
  }
  if (cursor === null || isJetstreamTimestampCursor(cursor)) {
    return { ...session, verify: "timestamp" };
  }
  if (witnessedSeq === null || witnessedUs === null) {
    throw new Error(
      `the saved position on ${service} has no witnessed time, so it cannot be verified; ` +
        "configure it as the only Jetstream service until it has saved one",
    );
  }
  return { ...session, verify: { seq: witnessedSeq, witnessedUs } };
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

/** Read events of `service` from a time on until `done` says so. False when it
 * does not start there, fails, or takes longer than `limitMs`; "expired" when it
 * says that it no longer has that time. */
async function probe(
  service: string,
  fromUs: number,
  limitMs: number,
  options: {
    collections: string[];
    kinds?: Array<"commit">;
    done: (event: JetstreamLiveEvent) => boolean;
    signal?: AbortSignal;
  },
): Promise<boolean | "expired"> {
  if (limitMs <= 0 || options.signal?.aborted) return false;
  const abort = new AbortController();
  const stop = () => abort.abort();
  const timer = setTimeout(stop, limitMs);
  options.signal?.addEventListener("abort", stop, { once: true });
  let found = false;
  const read = async () => {
    const events = new JetstreamLiveSubscription({
      url: service,
      cursor: fromUs,
      wantedCollections: options.collections,
      kinds: options.kinds,
      verify: "timestamp",
      signal: abort.signal,
    });
    for await (const event of events) {
      if (!options.done(event)) continue;
      // Do not wait for the closing handshake, which leaving the loop does.
      found = true;
      stop();
      return;
    }
  };
  try {
    // A socket that never opens must not hold the caller past the limit.
    const reading = read();
    reading.catch(() => {});
    await Promise.race([
      reading,
      new Promise<void>((resolve) =>
        abort.signal.addEventListener("abort", () => resolve(), { once: true }),
      ),
    ]);
  } catch (error) {
    if (error instanceof JetstreamLiveHistoryExpiredError) return "expired";
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", stop);
    stop();
  }
  return found;
}

const anchorKey = (did: string, commit: { collection: string; rkey: string; rev: string }) =>
  [did, commit.collection, commit.rkey, commit.rev].join(" ");

/** Find one of our last commits on `service`: when that service witnessed it,
 * and by how much that differs from the time we saved. Whatever its clock and
 * delay are, what it witnessed later follows from there. */
async function findAnchor(
  service: string,
  anchors: CommitAnchor[],
  limitMs: () => number,
  signal?: AbortSignal,
): Promise<{ us: number; offsetUs: number } | null> {
  const newest = anchors[0]!;
  const wanted = new Map(anchors.map((anchor) => [anchorKey(anchor.did, anchor), anchor]));
  const starts = [0, ...SEARCH_BACK_US].map((back) => newest.witnessedUs - back);
  try {
    // A service that was behind witnessed it long after others did.
    const originUs = parseTid(newest.rev).timestamp;
    if (newest.witnessedUs - originUs < MAX_ORIGIN_AGE_US) starts.push(originUs);
  } catch {
    // The other starting points remain.
  }
  let match: { us: number; offsetUs: number } | null = null;
  for (const start of [...new Set(starts)].sort((a, b) => b - a)) {
    if (start > newest.witnessedUs) continue;
    const found = await probe(service, start - FAILOVER_OVERLAP_US, limitMs(), {
      collections: [...new Set(anchors.map((anchor) => anchor.collection))],
      kinds: ["commit"],
      done(event) {
        if (event.kind !== "commit" || event.witnessed_us === undefined) return false;
        const anchor = wanted.get(anchorKey(event.did, event.commit));
        if (!anchor) return false;
        match = { us: event.witnessed_us, offsetUs: event.witnessed_us - anchor.witnessedUs };
        return true;
      },
      signal,
    });
    if (found === "expired") return null;
    if (found) return match;
  }
  return null;
}

/** Look for a service that can take over from one that failed or is silent.
 *
 * Nothing is moved here. `accept` tries the found position; its session changes
 * the namespace with its first checkpoint, so an attempt that delivers nothing
 * leaves everything as it was. The current service comes last, and only when it
 * answered without our position or stayed silent: its host name may have been
 * pointed at another instance. After a mere outage its own seq is still exact. */
export async function findTakeover<T>(
  db: Database,
  config: ContrailConfig,
  services: string[],
  position: LivePosition,
  options: {
    /** Why the current service made no progress; "silent" when connected. */
    failure: unknown;
    log: Logger;
    signal?: AbortSignal;
    /** End of the time for everything, `accept` included. */
    deadline?: number;
    accept: (session: LiveSession) => Promise<T | null>;
  },
): Promise<T | null> {
  const { cursor, failingSince } = position;
  const { failure, log, signal, deadline = Infinity } = options;
  if (cursor === null) return null;
  const silent = failure === "silent" || isIdleTimeout(failure);
  const longEnough = failingSince !== null && Date.now() - failingSince >= FAILOVER_AFTER_MS;
  // One failed attempt is not an outage, however long ago the last run was.
  if (!silent && failingSince === null) await saveFailingSince(db, position, Date.now());
  if (silent ? !progressOverdue(position) : !longEnough) return null;

  const fromTime = isJetstreamTimestampCursor(cursor);
  const lastUs = fromTime ? cursor : position.witnessedUs;
  if (lastUs === null || (!fromTime && position.anchors.length === 0)) {
    log.warn(
      `[ingest] ${position.service} is failing, but no commit with a witnessed time was saved ` +
        "that another service could be matched against",
    );
    return null;
  }
  // Silence can only be judged against the last event itself.
  if (silent && !fromTime && position.witnessedSeq !== cursor) return null;
  // During an outage any later event is missing. A connected service may just
  // be slow, so only events count that it had time to deliver.
  const sinceUs = silent ? lastUs + FAILOVER_OVERLAP_US : lastUs;
  const untilUs = silent ? Date.now() * 1_000 - FAILOVER_OVERLAP_US : Infinity;
  if (sinceUs >= untilUs) return null;

  const others = services.filter((service) => service !== position.service);
  const candidates =
    silent || isPositionLost(failure) ? [...others, position.service] : others;
  let evidence = false;
  for (const [index, service] of candidates.entries()) {
    if (signal?.aborted) return null;
    // Half of each candidate's share is for looking, the rest for `accept`.
    const share = (deadline - Date.now()) / (candidates.length - index);
    const lookUntil = Date.now() + share / 2;
    const limitMs = () => Math.min(PROBE_MS, lookUntil - Date.now());
    const anchor = fromTime
      ? { us: cursor, offsetUs: 0 }
      : await findAnchor(service, position.anchors, limitMs, signal);
    if (!anchor) {
      log.warn(`[ingest] none of our last commits was found on ${service}`);
      continue;
    }
    // Its times are compared with ours after removing the difference both showed
    // for the same commit. That difference may also be an old delay of either
    // service, so against a silent one an event must be newer with and without it.
    const newer = await probe(
      service,
      // The subscription starts this much earlier; see `JetstreamLiveSubscription`.
      sinceUs + (silent ? Math.max(0, anchor.offsetUs) : anchor.offsetUs) + JETSTREAM_V1_BRIDGE_OVERLAP_US,
      limitMs(),
      {
        collections: getCollectionNsids(config),
        done(event) {
          if (event.witnessed_us === undefined) return false;
          const seenUs = event.witnessed_us - anchor.offsetUs;
          const otherUs = silent ? event.witnessed_us : seenUs;
          return Math.min(seenUs, otherUs) > sinceUs && Math.max(seenUs, otherUs) <= untilUs;
        },
        signal,
      },
    );
    if (newer !== true) continue;
    evidence = true;
    if (!longEnough) break;
    const accepted = await options.accept({
      service,
      cursor: anchor.us - FAILOVER_OVERLAP_US,
      verify: "timestamp",
      fence: {
        namespace: crypto.randomUUID(),
        replaces: { namespace: position.namespace, cursor, service },
      },
    });
    if (accepted === null) continue;
    log.warn(
      `[ingest] leaving the position of ${position.service} (${failure}); ` +
        `continuing at ${service} from a commit both have`,
    );
    return accepted;
  }
  // Silence everywhere is a quiet network, not a failing service.
  if (silent && evidence !== (failingSince !== null)) {
    await saveFailingSince(db, position, evidence ? Date.now() : null);
  }
  return null;
}

/** `accept` for a caller that opens the stream itself afterwards: check that the
 * service still has the range from there on. */
export async function rangeHeld(
  config: ContrailConfig,
  session: LiveSession,
  signal?: AbortSignal,
): Promise<LiveSession | null> {
  const held = await probe(session.service, session.cursor!, PROBE_MS, {
    collections: getCollectionNsids(config),
    done: () => true,
    signal,
  });
  return held === true ? session : null;
}
