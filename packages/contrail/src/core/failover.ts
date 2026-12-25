import { parse as parseTid } from "@atcute/tid";
import {
  JETSTREAM_V1_BRIDGE_OVERLAP_US,
  JetstreamLiveHistoryExpiredError,
  JetstreamPositionError,
  JetstreamLiveSubscription,
  isJetstreamTimestampCursor,
  type JetstreamLiveEvent,
} from "./jetstream-live";
import { anchorKey } from "./live-ingest";
import {
  saveFailingSince,
  saveSearch,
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
/** Longest time, and most events, one connection of the search may take. */
const PROBE_MS = 3_000;
const PROBE_EVENTS = 10_000;

/** An event as one instance numbered and stamped it. No other instance has the
 * same pair, so a stream that starts with it comes from that instance. */
export interface SeenEvent {
  seq: number;
  witnessedUs: number;
}

/** One uninterrupted run in one seq namespace: where it reads, and what its
 * checkpoints must find in the database. */
export interface LiveSession {
  service: string;
  cursor: number | null;
  fence: CursorFence;
  /** Refuse a connection that does not start where it was asked to. */
  verify?: SeenEvent | "timestamp";
  verifyCollection?: string;
  /** The event at `cursor` was not ingested before. */
  includeStart?: boolean;
  /** Everything up to here is stored already, although `cursor` is earlier. */
  committed: number | null;
  /** Only events that came with a witnessed time, which `verify` can prove later,
   * count as progress. Later ones are read again. */
  provable: boolean;
  /** What the checkpoints of this session continue from. */
  start?: SeenEvent;
  anchors: CommitAnchor[];
  /** Set when reading from the service failed, as opposed to the database. */
  sourceFailed?: boolean;
}

/** Resume the durable service at its own seq. With several services every
 * connection has to prove that it is the same instance. With one it only has to
 * after that service has once said that it does not have the position. */
export function resumeSession(position: LivePosition, pooled: boolean): LiveSession {
  const { cursor, witnessedSeq, witnessedUs, service, anchors } = position;
  const session: LiveSession = {
    service,
    cursor,
    committed: cursor,
    fence: { namespace: position.namespace },
    provable: pooled,
    anchors,
  };
  if (cursor === null || isJetstreamTimestampCursor(cursor)) {
    return pooled ? { ...session, verify: "timestamp" } : session;
  }
  if (!pooled && !position.rejected) return session;
  if (witnessedSeq === null || witnessedUs === null || witnessedSeq > cursor) {
    if (pooled) {
      throw new Error(
        `no witnessed time was saved from ${service} yet, so its position cannot be ` +
          "verified; configure it as the only Jetstream service until it has saved one",
      );
    }
    throw new JetstreamPositionError(
      `${service} has rejected the saved cursor ${cursor}, and no witnessed time was saved to verify ` +
        "it with, so it is not used again. See docs/advanced/jetstream-failover.md",
    );
  }
  // The proof has to come from the stream that is then read, so it starts at the
  // event to prove even if later ones came without a witnessed time.
  const start = { seq: witnessedSeq, witnessedUs };
  return {
    ...session,
    cursor: witnessedSeq,
    start,
    verify: start,
    // Saved when the last event was a commit.
    ...(anchors[0]?.witnessedUs === witnessedUs ? { verifyCollection: anchors[0].collection } : {}),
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

/** How a read ended: as `onEvent` said, out of time or events, closed by the
 * service, without the position it asked for because that is too old or not
 * there, or because the service failed. */
type ReadEnd = "done" | "cut" | "closed" | "expired" | "lost" | "failed";

async function read(
  options: {
    service: string;
    cursor: number;
    verify: SeenEvent | "timestamp";
    collections: string[];
    kinds?: Array<"commit">;
    limitMs: number;
    signal?: AbortSignal;
    onConnect?: () => void;
  },
  onEvent: (event: JetstreamLiveEvent & { witnessed_us: number }) => boolean,
): Promise<ReadEnd> {
  options.onConnect?.();
  const abort = new AbortController();
  let end: ReadEnd | undefined;
  const finish = (how: ReadEnd) => {
    end ??= how;
    abort.abort();
  };
  const cut = () => finish("cut");
  const timer = setTimeout(cut, options.limitMs);
  options.signal?.addEventListener("abort", cut, { once: true });
  // Settled by the signal: leaving the loop waits for the closing handshake, and
  // a socket that never opens must not hold the caller past the limit.
  const ended = new Promise<void>((resolve) =>
    abort.signal.addEventListener("abort", () => resolve(), { once: true }),
  );
  void (async () => {
    let events = 0;
    const subscription = new JetstreamLiveSubscription({
      url: options.service,
      cursor: options.cursor,
      wantedCollections: options.collections,
      kinds: options.kinds,
      verify: options.verify,
      signal: abort.signal,
    });
    for await (const event of subscription) {
      if (end) return;
      const { witnessed_us } = event;
      if (witnessed_us !== undefined && onEvent({ ...event, witnessed_us })) return finish("done");
      if (++events >= PROBE_EVENTS) return finish("cut");
    }
    finish("closed");
  })().catch((error) =>
    finish(
      error instanceof JetstreamLiveHistoryExpiredError
        ? "expired"
        : isPositionLost(error)
          ? "lost"
          : "failed",
    ),
  );
  await ended;
  clearTimeout(timer);
  options.signal?.removeEventListener("abort", cut);
  return end!;
}

/** What is known about one service. Every step is saved, so a search that needs
 * more time than one run has goes on in the next instead of starting over. */
interface ServiceSearch {
  /** Where one of our commits is looked for: window, and time within it. */
  window?: number;
  fromUs?: number;
  /** Where it was found the last time. */
  foundUs?: number;
  /** The commit, and by how much the times of the two services differ. */
  anchor?: CommitAnchor & { offsetUs: number };
  /** It has events after our last one. */
  newer?: boolean;
  /** First event of an unbroken read up to the commit, and how far it got. */
  first?: SeenEvent;
  at?: SeenEvent;
  proven?: boolean;
}
interface Search {
  /** Whose turn it is, so that a slow service cannot starve the others. */
  next: number;
  services: Record<string, ServiceSearch>;
}

const MINUTE_US = 60_000_000;
const HOUR_US = 60 * MINUTE_US;

/** Times, by the clock of the other service, at which it may have witnessed our
 * newest commit. Its clock and both delays are unknown. */
function searchWindows(newest: CommitAnchor): Array<[number, number]> {
  const seen = newest.witnessedUs;
  const around = (us: number): [number, number] => [us - FAILOVER_OVERLAP_US, us + 10 * MINUTE_US];
  const windows = [around(seen)];
  try {
    // A service that was behind witnessed it long after others did.
    const originUs = parseTid(newest.rev).timestamp;
    const lagUs = seen - originUs;
    if (lagUs > FAILOVER_OVERLAP_US && lagUs < 36 * HOUR_US) windows.unshift(around(originUs));
  } catch {
    // The other windows remain.
  }
  for (const [from, to] of [
    [-10 * MINUTE_US, -MINUTE_US],
    [10 * MINUTE_US, HOUR_US],
    [-HOUR_US, -10 * MINUTE_US],
    [-6 * HOUR_US, -HOUR_US],
    [HOUR_US, 6 * HOUR_US],
    [-36 * HOUR_US, -6 * HOUR_US],
  ] as const) {
    windows.push([seen + from, seen + to]);
  }
  return windows;
}

/** Look for a service that can take over from one that failed or is silent.
 *
 * Nothing is moved here. The returned session starts at an event of the other
 * service from which one unbroken read reached one of our own commits. It has to
 * show that event again before anything is saved, and changes the namespace with
 * its first checkpoint, so an attempt that delivers nothing leaves everything as
 * it was. The current service comes last, and only when it answered without our
 * position or stayed silent: its host name may have been pointed at another
 * instance. After a mere outage its own seq is still exact. */
export async function findTakeover(
  db: Database,
  config: ContrailConfig,
  services: string[],
  position: LivePosition,
  options: {
    /** Why the current service made no progress; "silent" when connected. */
    failure: unknown;
    log: Logger;
    signal?: AbortSignal;
    /** Time for the search. */
    limitMs: number;
    /** Called before every connection of the search, for a caller that counts them. */
    onConnect?: () => void;
  },
): Promise<LiveSession | null> {
  const { cursor, failingSince, witnessedUs: lastUs } = position;
  const { failure, log, signal, limitMs, onConnect } = options;
  if (cursor === null) return null;
  const silent = failure === "silent" || isIdleTimeout(failure);
  const longEnough = failingSince !== null && Date.now() - failingSince >= FAILOVER_AFTER_MS;
  if (silent) {
    if (!progressOverdue(position)) {
      // It works again and is just quiet. The next failure starts a new count.
      if (failingSince !== null) await saveFailingSince(db, position, null);
      return null;
    }
  } else {
    // One failed attempt is not an outage, however long ago the last run was.
    if (failingSince === null) await saveFailingSince(db, position, Date.now());
    if (!longEnough) return null;
  }
  const collections = getCollectionNsids(config);
  const anchors = position.anchors.filter((anchor) => collections.includes(anchor.collection));
  if (isJetstreamTimestampCursor(cursor) || lastUs === null || anchors.length === 0) {
    // A time alone is no position on another service: its clock may differ, and
    // events would be skipped without a trace.
    if (!silent) {
      log.error(
        `[ingest] ${position.service} is failing, and no commit was saved from it yet that another ` +
          "service could be matched against. Ingestion continues when it is back. To start on " +
          "another service instead, see docs/advanced/jetstream-failover.md",
      );
    }
    return null;
  }

  // During an outage any later event is missing. A connected service may just
  // be slow, so only events count that it had time to deliver.
  const sinceUs = silent ? lastUs + FAILOVER_OVERLAP_US : lastUs;
  const untilUs = silent ? Date.now() * 1_000 - FAILOVER_OVERLAP_US : Infinity;
  if (sinceUs >= untilUs) return null;

  const wanted = new Map(anchors.map((anchor) => [anchorKey(anchor), anchor]));
  const windows = searchWindows(anchors[0]!);
  const until = Date.now() + limitMs;
  /** A step that ended without an event is only believed after this long. A
   * shorter one is repeated first thing in the next run. */
  const fullMs = Math.min(PROBE_MS, limitMs * 0.6);

  /** Go on with one service: "proven", "no" for now, or "later" when the time
   * was over before that could be said. */
  const advance = async (service: string, state: ServiceSearch): Promise<"proven" | "no" | "later"> => {
    const forget = () => {
      for (const key of Object.keys(state)) delete state[key as keyof ServiceSearch];
    };
    for (;;) {
      const stepMs = Math.min(PROBE_MS, until - Date.now());
      if (stepMs <= 0 || signal?.aborted) return "later";
      const step = { service, collections, limitMs: stepMs, signal, onConnect };
      const full = stepMs >= fullMs;

      if (!state.anchor) {
        const window: [number, number] | undefined =
          state.foundUs === undefined
            ? windows[state.window ?? 0]
            : [state.foundUs - MINUTE_US, state.foundUs + MINUTE_US];
        if (!window) {
          forget();
          log.warn(`[ingest] none of our last commits was found on ${service}`);
          return "no";
        }
        const from = state.fromUs ?? window[0];
        let reached = from;
        const end = await read(
          { ...step, cursor: from, verify: "timestamp", kinds: ["commit"] },
          (event) => {
            if (event.kind !== "commit") return false;
            reached = Math.max(reached, event.witnessed_us);
            const known = wanted.get(anchorKey({ did: event.did, ...event.commit }));
            if (known) {
              state.anchor = {
                ...known,
                witnessedUs: event.witnessed_us,
                offsetUs: event.witnessed_us - known.witnessedUs,
              };
            }
            return known !== undefined || event.witnessed_us > window[1];
          },
        );
        if (end === "failed") return "no";
        if (state.anchor) {
          delete state.window;
          delete state.fromUs;
          delete state.foundUs;
        } else if (end === "cut" && reached > from) {
          state.fromUs = reached;
        } else if (end === "cut" && !full) {
          return "later";
        } else {
          const known = state.foundUs !== undefined;
          let next = known ? 0 : (state.window ?? 0) + 1;
          // Nothing older is there either.
          if (end === "expired") while (windows[next] && windows[next]![0] <= from) next++;
          state.window = next;
          delete state.fromUs;
          delete state.foundUs;
        }
        continue;
      }

      const { offsetUs } = state.anchor;
      if (!state.newer) {
        // Its times are compared with ours after removing the difference both
        // showed for the same commit. That difference may also be an old delay of
        // either service, so against a silent one an event must be newer with and
        // without it.
        const end = await read(
          {
            ...step,
            // The subscription starts this much earlier, see its constructor.
            cursor:
              sinceUs + (silent ? Math.max(0, offsetUs) : offsetUs) + JETSTREAM_V1_BRIDGE_OVERLAP_US,
            verify: "timestamp",
          },
          (event) => {
            const seenUs = event.witnessed_us - offsetUs;
            const otherUs = silent ? event.witnessed_us : seenUs;
            return Math.min(seenUs, otherUs) > sinceUs && Math.max(seenUs, otherUs) <= untilUs;
          },
        );
        if (end !== "done") {
          if (end === "cut" && !full) return "later";
          // Look the commit up again next time: the name may stand for another
          // instance by then.
          const foundUs = state.anchor.witnessedUs;
          if (end !== "failed") forget();
          if (end !== "failed") state.foundUs = foundUs;
          return "no";
        }
        state.newer = true;
      }
      if (!longEnough) return "no";
      if (state.proven) return "proven";

      // One unbroken read from before the commit up to it. Interrupted by time,
      // it continues at an event it has seen, which only this instance can show.
      const target = state.anchor;
      const targetKey = anchorKey(target);
      const before = state.at?.seq;
      const end = await read(
        state.at
          ? { ...step, cursor: state.at.seq, verify: state.at }
          : { ...step, cursor: target.witnessedUs - FAILOVER_OVERLAP_US, verify: "timestamp" },
        (event) => {
          state.at = { seq: event.seq, witnessedUs: event.witnessed_us };
          state.first ??= state.at;
          state.proven =
            event.kind === "commit" &&
            event.witnessed_us === target.witnessedUs &&
            anchorKey({ did: event.did, ...event.commit }) === targetKey;
          return state.proven || event.witnessed_us > target.witnessedUs;
        },
      );
      if (state.proven) continue;
      if (end === "cut" && state.at?.seq !== before) continue;
      if (end === "cut" && !full) return "later";
      // Another instance answers there now, or its archive does not reach back.
      if (end !== "failed" && end !== "cut") forget();
      return "no";
    }
  };

  const others = services.filter((service) => service !== position.service);
  const candidates =
    silent || isPositionLost(failure) ? [...others, position.service] : others;
  const saved = JSON.stringify(position.search);
  const search = (position.search as Search | null) ?? { next: 0, services: {} };
  let found: string | null = null;
  let unfinished = false;
  const first = search.next % candidates.length;
  for (let turn = 0; turn < candidates.length; turn++) {
    const index = (first + turn) % candidates.length;
    const service = candidates[index]!;
    const verdict = await advance(service, (search.services[service] ??= {}));
    if (verdict === "no") continue;
    // An unfinished one goes on first in the next run. Not twice in a row for the
    // current service: silent as it is, it would use up the time of every run. If
    // the attempt with a proven service fails, the next one has its turn.
    const yields = verdict === "proven" || (service === position.service && turn === 0);
    search.next = yields ? index + 1 : index;
    if (verdict === "proven") found = service;
    else unfinished = true;
    break;
  }
  if (JSON.stringify(search) !== saved) await saveSearch(db, position, search);
  // Silence everywhere is a quiet network, not a failing service.
  const evidence = Object.values(search.services).some((state) => state.newer);
  if (silent && evidence !== (failingSince !== null) && (evidence || !unfinished)) {
    await saveFailingSince(db, position, evidence ? Date.now() : null);
  }
  if (!found) return null;

  const { anchor, first: start } = search.services[found]!;
  const { offsetUs: _, ...shared } = anchor!;
  log.warn(
    `[ingest] trying to continue at ${found} from a commit both have, because ` +
      `${position.service} makes no progress (${failure})`,
  );
  return {
    service: found,
    cursor: start!.seq,
    committed: start!.seq - 1,
    includeStart: true,
    verify: start!,
    start: start!,
    provable: true,
    anchors: [shared],
    fence: {
      namespace: crypto.randomUUID(),
      replaces: { namespace: position.namespace, cursor, service: found },
    },
  };
}

/** The service did not show the event it was proven by: search it again. */
export async function forgetTakeover(
  db: Database,
  position: LivePosition,
  service: string,
): Promise<void> {
  const search = position.search as Search | null;
  if (!search?.services[service]) return;
  delete search.services[service];
  await saveSearch(db, position, search);
}
