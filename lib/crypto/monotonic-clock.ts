/**
 * Monotonic time for the PIN lockout (SEC-23). Native: Android `SystemClock.elapsedRealtime()` +
 * `Settings.Global.BOOT_COUNT`, iOS `mach_continuous_time()` + `kern.bootsessionuuid`
 * (modules/gdot-hardware-keys `monotonicClock`). Neither changes when the user sets the clock.
 *
 * Fallback (web, Expo Go, dev clients built before round 3): the wall clock in one fixed "boot".
 * A clock moved backwards still restarts the delay (conservative); moving it forward would skip
 * the delay on such builds only — they are flagged by `isMonotonicClockNative()`.
 */
import nativeModule from "gdot-hardware-keys";

import type { LockoutClock, LockoutTime } from "./pin-lockout";

export const WALL_CLOCK_BOOT_ID = "wall-clock";

export function isMonotonicClockNative(): boolean {
  return typeof nativeModule?.monotonicClock === "function";
}

export const appLockoutClock: LockoutClock = (): LockoutTime => {
  try {
    const r = nativeModule?.monotonicClock?.();
    if (r && Number.isFinite(r.elapsedMs) && typeof r.bootId === "string" && r.bootId.length > 0) {
      return { mono: Math.floor(r.elapsedMs), bootId: `boot:${r.bootId}` };
    }
  } catch {
    /* fall back below */
  }
  return { mono: Date.now(), bootId: WALL_CLOCK_BOOT_ID };
};
