import { describe, expect, it } from "vitest";

import { compareSemver, isOlderVersion, parseSemver } from "./semver";

describe("semver helpers (P2-07)", () => {
  it("parses plain, short, prefixed and suffixed versions", () => {
    expect(parseSemver("0.4.0")).toEqual([0, 4, 0]);
    expect(parseSemver("0.4")).toEqual([0, 4, 0]);
    expect(parseSemver(" v1.2.3 ")).toEqual([1, 2, 3]);
    expect(parseSemver("0.5.0-beta.1")).toEqual([0, 5, 0]);
    expect(parseSemver("0.5.0+42")).toEqual([0, 5, 0]);
  });

  it("rejects malformed input", () => {
    for (const bad of [null, undefined, "", "abc", "1", "1.2.3.4", "1..2", "-1.0.0", "1.2.x", "9999999999.0.0"]) {
      expect(parseSemver(bad as string)).toBeNull();
    }
  });

  it("compares numerically, not lexically", () => {
    expect(compareSemver("0.10.0", "0.9.9")).toBe(1);
    expect(compareSemver("0.4.0", "0.4.0-rc.1")).toBe(0);
    expect(compareSemver("0.3.9", "0.4.0")).toBe(-1);
    expect(compareSemver("1.0.0", "0.99.99")).toBe(1);
    expect(compareSemver("x", "0.4.0")).toBeNull();
  });

  it("isOlderVersion is false for equal, newer or unknown versions", () => {
    expect(isOlderVersion("0.3.0", "0.4.0")).toBe(true);
    expect(isOlderVersion("0.4.0", "0.4.0")).toBe(false);
    expect(isOlderVersion("0.5.0", "0.4.0")).toBe(false);
    expect(isOlderVersion(null, "0.4.0")).toBe(false);
    expect(isOlderVersion("garbage", "0.4.0")).toBe(false);
  });
});
