import { vi } from "vitest";

/** Latency on a faked clock for requests that are open at the same time. Each
 * call ends at its own time, the earliest first, and the clock moves to it. So
 * a slow request does not hold a fast one up, as it would not in real time.
 * Needs `vi.useFakeTimers({ toFake: ["Date"] })`. */
export function virtualLatency(): (ms: number) => Promise<void> {
  const waiting: Array<{ due: number; done: () => void }> = [];
  let pumping = false;
  const pump = () => {
    if (waiting.length === 0) {
      pumping = false;
      return;
    }
    let first = 0;
    for (let index = 1; index < waiting.length; index++) {
      if (waiting[index]!.due < waiting[first]!.due) first = index;
    }
    const [next] = waiting.splice(first, 1);
    vi.setSystemTime(Math.max(Date.now(), next!.due));
    next!.done();
    // What it was waited for goes on, and may ask again, before the next ends.
    setImmediate(pump);
  };
  return (ms) =>
    new Promise<void>((done) => {
      waiting.push({ due: Date.now() + ms, done });
      if (!pumping) {
        pumping = true;
        setImmediate(pump);
      }
    });
}
