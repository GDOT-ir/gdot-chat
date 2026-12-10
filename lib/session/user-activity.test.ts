import { describe, expect, it, vi } from "vitest";

import { USER_ACTIVITY_THROTTLE_MS, UserActivity, reportUserActivity, userActivity } from "./user-activity";

function rig(interval = 5_000) {
  let t = 1_000_000 + Math.floor(Math.random() * 1e6);
  const a = new UserActivity(interval, () => t);
  const hits = vi.fn();
  a.subscribe(hits);
  return { a, hits, advance: (ms: number) => void (t += ms), back: (ms: number) => void (t -= ms) };
}

describe("UserActivity throttle", () => {
  it("first report goes through; reports inside the window are dropped; the next window passes", () => {
    const r = rig();
    r.a.report();
    expect(r.hits).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 50; i++) {
      r.advance(90);
      r.a.report();
    }
    expect(r.hits).toHaveBeenCalledTimes(1);
    r.advance(5_000 - 50 * 90);
    r.a.report();
    expect(r.hits).toHaveBeenCalledTimes(2);
  });

  it("a clock that goes backwards does not silence reports", () => {
    const r = rig();
    r.a.report();
    r.back(60_000);
    r.a.report();
    expect(r.hits).toHaveBeenCalledTimes(2);
  });

  it("unsubscribe stops calls; a throwing listener does not stop the others", () => {
    const r = rig(0);
    const other = vi.fn();
    const off = r.a.subscribe(() => {
      throw new Error("boom");
    });
    r.a.subscribe(other);
    expect(() => r.a.report()).not.toThrow();
    expect(other).toHaveBeenCalledTimes(1);
    off();
    r.advance(1);
    r.a.report();
    expect(other).toHaveBeenCalledTimes(2);
    expect(r.hits).toHaveBeenCalledTimes(2);
  });

  it("the shared instance is throttled well under the shortest idle lock (2 min)", () => {
    expect(USER_ACTIVITY_THROTTLE_MS).toBeGreaterThan(0);
    expect(USER_ACTIVITY_THROTTLE_MS).toBeLessThanOrEqual(10_000);
    const hit = vi.fn();
    const off = userActivity.subscribe(hit);
    for (let i = 0; i < 20; i++) reportUserActivity();
    expect(hit.mock.calls.length).toBeLessThanOrEqual(1);
    off();
  });
});
