// An anonymous open of a group's meta Space: what it asks the database, and
// that it still clears the application's own write before it reads.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GROUP, META, MINUTE, world } from "./support/runtime.js";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-14T12:00:00Z"));
});
afterEach(() => vi.useRealTimers());
describe("an anonymous open of a meta Space", () => {
  it("asks the database less: no freshness read and no settling unless the application wrote", async () => {
    const w = await world();
    await w.publish(META, ["member"], true);
    const cold = await w.measure(() => w.groups.open({ space: META }));
    expect(cold.result).toEqual({ read: true, via: "public" });
    // Was eight calls: the check, the sign-off (freshness, settle), the check again.
    expect(cold.calls).toBe(4);
    const warm = await w.measure(() => w.groups.open({ space: META }));
    expect(warm.calls).toBe(3);
  });

  it("still settles the application's own write before it reads", async () => {
    const w = await world();
    await w.publish(META, ["member"], true);
    expect((await w.groups.open({ space: META })).read).toBe(true);
    vi.setSystemTime(Date.now() + 10 * MINUTE);
    await w.store.wrote(META, GROUP, Date.now());
    expect((await w.store.space(META))?.wroteAt).toBeGreaterThan(0);
    // Stored copy refused for what the application wrote; the host answers; a verified pass settles it.
    expect(await w.groups.open({ space: META })).toEqual({ read: true, via: "public" });
    expect((await w.store.space(META))?.wroteAt).toBe(0);
  });
});
