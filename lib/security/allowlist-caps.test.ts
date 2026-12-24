import { describe, expect, it } from "vitest";
import { checkAllowlistCaps, formatAllowlistCapIssues } from "./allowlist-caps";

describe("allowlist-caps ratchet helper", () => {
  it("passes when every tracker ID matches its exact cap", () => {
    const res = checkAllowlistCaps(["SEC-1", "SEC-1", "SEC-2"], {
      "SEC-1": 2,
      "SEC-2": 1,
    });
    expect(res.ok).toBe(true);
    expect(formatAllowlistCapIssues(res)).toEqual([]);
  });

  it("fails when a tracker ID exceeds its cap", () => {
    const res = checkAllowlistCaps(["SEC-1", "SEC-1", "SEC-1"], { "SEC-1": 2 });
    expect(res.ok).toBe(false);
    expect(res.overCap).toEqual(["SEC-1: actual=3 > cap=2"]);
  });

  it("fails when a tracker ID drops below its cap (ratchet must tighten)", () => {
    const res = checkAllowlistCaps(["SEC-1"], { "SEC-1": 2 });
    expect(res.ok).toBe(false);
    expect(res.underCap).toEqual(["SEC-1: actual=1 < cap=2 (lower the cap)"]);
  });

  it("fails on uncapped tracker IDs and stale caps with zero entries", () => {
    const res = checkAllowlistCaps(["SEC-NEW"], { "SEC-OLD": 1 });
    expect(res.ok).toBe(false);
    expect(res.uncappedTrackerIds).toEqual(["SEC-NEW (actual=1)"]);
    expect(res.staleCapIds).toEqual(["SEC-OLD: cap=1 has 0 entries (remove stale cap)"]);
  });
});
