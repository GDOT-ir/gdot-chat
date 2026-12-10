/** Phase 2 round 3 — API tests of the wrong-PIN schedule, monotonic time and attempt limit. */
import { describe, expect, it } from "vitest";

import { AppAuthError } from "@/lib/auth/app-auth-error";

import {
  assertPinUnlockAllowed,
  attemptsLeft,
  DEFAULT_PIN_ATTEMPT_LIMIT,
  emptyPinLockoutState,
  formatWait,
  lockoutDelayForFailures,
  normalizePinLockoutState,
  parsePinAttemptLimit,
  parsePinLockoutState,
  PIN_LOCKOUT_SCHEDULE_MS,
  registerPinFailure,
  registerPinSuccess,
  remainingLockoutMs,
  serializePinLockoutState,
  type LockoutTime,
} from "./pin-lockout";

const boot = () => `boot-${crypto.randomUUID()}`;
const at = (mono: number, bootId: string): LockoutTime => ({ mono, bootId });
const fail = (n: number, t: LockoutTime) => {
  let s = emptyPinLockoutState();
  for (let i = 0; i < n; i++) s = registerPinFailure(s, t);
  return s;
};

describe("pin-lockout (round 3)", () => {
  it("schedule: 1–4 → none, 5 → 30 s, 6 → 1 min, 7 → 5 min, 8 → 15 min, 9+ → 1 h", () => {
    expect([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 15].map(lockoutDelayForFailures)).toEqual([
      0, 0, 0, 0, 30_000, 60_000, 300_000, 900_000, 3_600_000, 3_600_000, 3_600_000,
    ]);
    expect(PIN_LOCKOUT_SCHEDULE_MS.at(-1)).toBe(3_600_000);
  });

  it("the delay runs on the monotonic clock of one boot; success resets", () => {
    const b = boot();
    const t0 = 10_000 + Math.floor(Math.random() * 1e6);
    const s = fail(5, at(t0, b));
    expect(() => assertPinUnlockAllowed(s, at(t0, b))).toThrow(AppAuthError);
    expect(remainingLockoutMs(s, at(t0 + 10_000, b))).toBe(20_000);
    expect(() => assertPinUnlockAllowed(s, at(t0 + 30_000, b))).not.toThrow();
    expect(registerPinSuccess()).toEqual(emptyPinLockoutState());
  });

  it("changing the wall clock cannot skip a delay (only monotonic time counts)", () => {
    const b = boot();
    const s = fail(6, at(5_000, b));
    // Wall clock moved forward a day: monotonic time barely moved → still locked.
    const realDateNow = Date.now;
    try {
      Date.now = () => realDateNow() + 86_400_000;
      expect(remainingLockoutMs(s, at(5_100, b))).toBe(59_900);
    } finally {
      Date.now = realDateNow;
    }
  });

  it("a monotonic clock that went backwards, or another boot, restarts the remaining delay (conservative)", () => {
    const b = boot();
    const s = fail(7, at(1_000_000, b));
    expect(remainingLockoutMs(s, at(10, b))).toBe(300_000);
    const afterReboot = boot();
    // 4 minutes passed before the reboot and the state was re-anchored then:
    const seen = normalizePinLockoutState(s, at(1_000_000 + 240_000, b));
    expect(seen.delayMs).toBe(60_000);
    expect(remainingLockoutMs(seen, at(3, afterReboot))).toBe(60_000);
    const anchored = normalizePinLockoutState(seen, at(3, afterReboot));
    expect(anchored).toMatchObject({ delayMs: 60_000, anchorMono: 3, bootId: afterReboot });
    expect(remainingLockoutMs(anchored, at(60_003, afterReboot))).toBe(0);
  });

  it("attempt limit: 5 / 10 / 20, default 10; attempts left counts down to 0", () => {
    expect(DEFAULT_PIN_ATTEMPT_LIMIT).toBe(10);
    expect(parsePinAttemptLimit(null)).toBe(10);
    expect(parsePinAttemptLimit("5")).toBe(5);
    expect(parsePinAttemptLimit("20")).toBe(20);
    expect(parsePinAttemptLimit("0")).toBe(10);
    expect(parsePinAttemptLimit("off")).toBe(10);
    const b = boot();
    expect(attemptsLeft(fail(9, at(0, b)), 10)).toBe(1);
    expect(attemptsLeft(fail(10, at(0, b)), 10)).toBe(0);
    expect(attemptsLeft(fail(12, at(0, b)), 10)).toBe(0);
  });

  it("serialize/parse round-trips; an old wall-clock record keeps its count and gets the new delay", () => {
    const s = fail(3 + Math.floor(Math.random() * 6), at(777, boot()));
    expect(parsePinLockoutState(serializePinLockoutState(s))).toEqual(s);
    const old = parsePinLockoutState(JSON.stringify({ failedCount: 6, lockedUntil: Date.now() + 5_000 }));
    expect(old).toMatchObject({ failedCount: 6, delayMs: 60_000, bootId: "" });
    expect(remainingLockoutMs(old, at(1, boot()))).toBe(60_000);
    expect(parsePinLockoutState("{bad")).toEqual(emptyPinLockoutState());
    expect(parsePinLockoutState(JSON.stringify({ v: 2, failedCount: 1 }))).toEqual(emptyPinLockoutState());
  });

  it("formats waits for the lock screen", () => {
    expect(formatWait(29_001)).toBe("30s");
    expect(formatWait(60_000)).toBe("1 min");
    expect(formatWait(90_000)).toBe("1 min 30s");
    expect(formatWait(3_600_000)).toBe("1 h");
  });
});
