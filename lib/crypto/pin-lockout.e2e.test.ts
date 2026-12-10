/** Phase 2 round 3 — E2E of the lockout state across "app restarts" and a reboot (serialized state). */
import { describe, expect, it } from "vitest";

import {
  assertPinUnlockAllowed,
  emptyPinLockoutState,
  normalizePinLockoutState,
  parsePinLockoutState,
  registerPinFailure,
  serializePinLockoutState,
  type LockoutTime,
} from "./pin-lockout";

describe("pin-lockout E2E", () => {
  it("a delay survives restarts (stored), restarts from the remaining value after a reboot, then allows", () => {
    const bootA = `a-${crypto.randomUUID()}`;
    const bootB = `b-${crypto.randomUUID()}`;
    let stored = serializePinLockoutState(emptyPinLockoutState());
    const t = (mono: number, bootId: string): LockoutTime => ({ mono, bootId });
    for (let i = 0; i < 6; i++) stored = serializePinLockoutState(registerPinFailure(parsePinLockoutState(stored), t(1_000, bootA)));
    // App restart in the same boot, 20 s later: still 40 s to wait.
    let s = normalizePinLockoutState(parsePinLockoutState(stored), t(21_000, bootA));
    expect(s.delayMs).toBe(40_000);
    stored = serializePinLockoutState(s);
    // Reboot: monotonic time restarts near 0; the remaining 40 s apply again from now.
    s = normalizePinLockoutState(parsePinLockoutState(stored), t(500, bootB));
    expect(() => assertPinUnlockAllowed(s, t(500, bootB))).toThrow(/40s/);
    expect(() => assertPinUnlockAllowed(s, t(40_500, bootB))).not.toThrow();
  });
});
