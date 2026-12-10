/** Phase 2 round 3 — the lockout clock: native monotonic time with a boot id, wall-clock fallback. */
import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(() => {
  vi.resetModules();
  vi.doUnmock("gdot-hardware-keys");
});

async function load(native: unknown) {
  vi.resetModules();
  vi.doMock("gdot-hardware-keys", () => ({ default: native }));
  return import("./monotonic-clock");
}

describe("appLockoutClock", () => {
  it("uses the native monotonic clock and boot id when the module has it", async () => {
    const bootId = `c${Math.floor(Math.random() * 1000)}`;
    const elapsedMs = 123_456.7 + Math.random();
    const m = await load({ monotonicClock: () => ({ elapsedMs, bootId }) });
    expect(m.isMonotonicClockNative()).toBe(true);
    expect(m.appLockoutClock()).toEqual({ mono: Math.floor(elapsedMs), bootId: `boot:${bootId}` });
  });

  it("falls back to the wall clock without the native module, on a bad answer, or on a throw", async () => {
    for (const native of [null, {}, { monotonicClock: () => ({ elapsedMs: NaN, bootId: "x" }) }, { monotonicClock: () => ({ elapsedMs: 1, bootId: "" }) }, { monotonicClock: () => { throw new Error("no"); } }]) {
      const m = await load(native);
      const before = Date.now();
      const t = m.appLockoutClock();
      expect(t.bootId).toBe(m.WALL_CLOCK_BOOT_ID);
      expect(t.mono).toBeGreaterThanOrEqual(before);
    }
  });
});
