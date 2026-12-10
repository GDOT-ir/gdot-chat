/** Phase 2 round 5 — API tests of the auto-lock / privacy settings (parse, defaults, storage). */
import { beforeEach, describe, expect, it } from "vitest";
import * as SecureStore from "expo-secure-store";

import {
  defaultLockPrefs,
  deleteLockPrefs,
  IDLE_LOCK_OPTIONS_MS,
  idleLockLabel,
  loadLockPrefs,
  LOCK_TIMEOUT_OPTIONS_MS,
  lockTimeoutLabel,
  parseLockPrefs,
  saveLockPrefs,
  SECURE_STORE_LOCK_PREFS_KEY,
} from "./lock-prefs";

beforeEach(() => (SecureStore as { __resetSecureStoreStub?: () => void }).__resetSecureStoreStub?.());

describe("lock prefs", () => {
  it("defaults: Immediately, idle off, switcher cover on, screenshot block on Android only (D6)", () => {
    expect(defaultLockPrefs("android")).toEqual({ timeoutMs: 0, idleMs: 0, hideInSwitcher: true, screenSecurity: true });
    expect(defaultLockPrefs("ios")).toEqual({ timeoutMs: 0, idleMs: 0, hideInSwitcher: true, screenSecurity: false });
  });

  it("offers Immediately / 30 s / 1 / 5 / 15 min (no 'never') and idle Off / 2 / 5 / 15 min", () => {
    expect([...LOCK_TIMEOUT_OPTIONS_MS]).toEqual([0, 30_000, 60_000, 300_000, 900_000]);
    expect([...IDLE_LOCK_OPTIONS_MS]).toEqual([0, 120_000, 300_000, 900_000]);
    expect(LOCK_TIMEOUT_OPTIONS_MS.map(lockTimeoutLabel)).toEqual(["Immediately", "30 s", "1 min", "5 min", "15 min"]);
    expect(IDLE_LOCK_OPTIONS_MS.map(idleLockLabel)).toEqual(["Off", "2 min", "5 min", "15 min"]);
  });

  it("round trip through SecureStore; any value outside the options falls back to the default", async () => {
    const d = defaultLockPrefs("android");
    expect(await loadLockPrefs(d)).toEqual(d);
    const mine = { timeoutMs: 300_000, idleMs: 120_000, hideInSwitcher: false, screenSecurity: false } as const;
    await saveLockPrefs(mine);
    expect(await loadLockPrefs(d)).toEqual(mine);
    for (const bad of [-1, 1, 3_600_000, Infinity, "300000", null]) {
      expect(parseLockPrefs(JSON.stringify({ timeoutMs: bad, idleMs: bad }), d)).toMatchObject({ timeoutMs: 0, idleMs: 0 });
    }
    expect(parseLockPrefs("{oops", d)).toEqual(d);
    expect(parseLockPrefs(JSON.stringify({ hideInSwitcher: "yes" }), d).hideInSwitcher).toBe(true);
  });

  it("delete resets to defaults", async () => {
    await saveLockPrefs({ timeoutMs: 900_000, idleMs: 900_000, hideInSwitcher: false, screenSecurity: false });
    await deleteLockPrefs();
    expect(await SecureStore.getItemAsync(SECURE_STORE_LOCK_PREFS_KEY)).toBeNull();
    expect(await loadLockPrefs(defaultLockPrefs("ios"))).toEqual(defaultLockPrefs("ios"));
  });
});
