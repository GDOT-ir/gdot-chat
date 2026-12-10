/**
 * Wrong-PIN attempt limit (Phase 2 round 3, D4).
 *
 *  - Delays by failure count: 1–4 → none, 5 → 30 s, 6 → 1 min, 7 → 5 min, 8 → 15 min, 9+ → 1 h.
 *  - The Nth wrong PIN (attempt limit N = 5 / 10 / 20, default 10) erases the phone's data.
 *  - Time is a MONOTONIC clock (Android elapsedRealtime, iOS mach_continuous_time; see
 *    monotonic-clock.ts), so changing the system clock does not skip a delay (SEC-23). The state
 *    remembers the boot it was anchored in; after a reboot (or a clock that went backwards) the
 *    stored remaining delay starts again from that moment (conservative).
 *  - The failure is stored BEFORE the PIN is checked (KekManager) and cleared only on success.
 *
 * An attacker with root can reset this counter: it is a UI-level defence. The hardware binding
 * of the DB key (round 2) is what stops offline guessing.
 */
import { AppAuthError } from "@/lib/auth/app-auth-error";

/** Monotonic time: ms since boot, plus an id of that boot. */
export type LockoutTime = { mono: number; bootId: string };
export type LockoutClock = () => LockoutTime;
/** Legacy test clock (ms); treated as monotonic within one fixed boot. */
export type Clock = () => number;

/** Delay after the failure with this count (index = failure count, last entry repeats). */
export const PIN_LOCKOUT_SCHEDULE_MS = [
  0,
  0,
  0,
  0,
  0,
  30_000,
  60_000,
  5 * 60_000,
  15 * 60_000,
  60 * 60_000,
] as const;

export const PIN_ATTEMPT_LIMITS = [5, 10, 20] as const;
export type PinAttemptLimit = (typeof PIN_ATTEMPT_LIMITS)[number];
export const DEFAULT_PIN_ATTEMPT_LIMIT: PinAttemptLimit = 10;

export function parsePinAttemptLimit(raw: string | null): PinAttemptLimit {
  const n = raw === null ? NaN : Number(raw);
  return (PIN_ATTEMPT_LIMITS as readonly number[]).includes(n) ? (n as PinAttemptLimit) : DEFAULT_PIN_ATTEMPT_LIMIT;
}

export type PinLockoutState = {
  v: 2;
  failedCount: number;
  /** Delay still to wait, counted from `anchorMono` in boot `bootId`. */
  delayMs: number;
  anchorMono: number;
  bootId: string;
};

export function emptyPinLockoutState(): PinLockoutState {
  return { v: 2, failedCount: 0, delayMs: 0, anchorMono: 0, bootId: "" };
}

export function lockoutDelayForFailures(failedCount: number): number {
  const idx = Math.min(Math.max(0, failedCount), PIN_LOCKOUT_SCHEDULE_MS.length - 1);
  return PIN_LOCKOUT_SCHEDULE_MS[idx]!;
}

/** Wait left at `t`. Another boot or a clock that went backwards → the full stored delay. */
export function remainingLockoutMs(state: PinLockoutState, t: LockoutTime): number {
  if (state.delayMs <= 0) return 0;
  if (t.bootId !== state.bootId || t.mono < state.anchorMono) return state.delayMs;
  return Math.max(0, state.delayMs - (t.mono - state.anchorMono));
}

/**
 * Re-anchor the state at `t` (remaining delay from now). Persisting this after every check means
 * a reboot restarts at the remaining value seen last, not at the full delay.
 */
export function normalizePinLockoutState(state: PinLockoutState, t: LockoutTime): PinLockoutState {
  const delayMs = remainingLockoutMs(state, t);
  return { v: 2, failedCount: state.failedCount, delayMs, anchorMono: t.mono, bootId: t.bootId };
}

export function assertPinUnlockAllowed(state: PinLockoutState, t: LockoutTime): void {
  const wait = remainingLockoutMs(state, t);
  if (wait > 0) {
    throw new AppAuthError("LOCKOUT", `Too many failed PIN attempts. Try again in ${formatWait(wait)}.`);
  }
}

export function registerPinFailure(state: PinLockoutState, t: LockoutTime): PinLockoutState {
  const failedCount = state.failedCount + 1;
  return { v: 2, failedCount, delayMs: lockoutDelayForFailures(failedCount), anchorMono: t.mono, bootId: t.bootId };
}

export function registerPinSuccess(): PinLockoutState {
  return emptyPinLockoutState();
}

/** Attempts left before the wipe (0 = the limit is reached). */
export function attemptsLeft(state: PinLockoutState, limit: number): number {
  return Math.max(0, limit - state.failedCount);
}

export function formatWait(ms: number): string {
  const s = Math.ceil(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rest = s % 60;
  if (m < 60) return rest ? `${m} min ${rest}s` : `${m} min`;
  const h = Math.floor(m / 60);
  const mm = m % 60;
  return mm ? `${h} h ${mm} min` : `${h} h`;
}

const int = (x: unknown): number | null => (typeof x === "number" && Number.isFinite(x) ? Math.max(0, Math.floor(x)) : null);

/**
 * Parse the stored state. A pre-round-3 record ({failedCount, lockedUntil} on the wall clock) keeps
 * its count and gets the new delay for it (re-anchored at the next check). Unreadable → empty.
 */
export function parsePinLockoutState(raw: string | null): PinLockoutState {
  if (!raw) return emptyPinLockoutState();
  try {
    const p = JSON.parse(raw) as Record<string, unknown>;
    const failedCount = int(p.failedCount);
    if (failedCount === null) return emptyPinLockoutState();
    if (p.v === 2) {
      const delayMs = int(p.delayMs);
      const anchorMono = int(p.anchorMono);
      if (delayMs === null || anchorMono === null || typeof p.bootId !== "string") return emptyPinLockoutState();
      return { v: 2, failedCount, delayMs, anchorMono, bootId: p.bootId };
    }
    // v1 (wall clock): unknown boot → the full delay for this count applies from the next check.
    return { v: 2, failedCount, delayMs: lockoutDelayForFailures(failedCount), anchorMono: 0, bootId: "" };
  } catch {
    return emptyPinLockoutState();
  }
}

export function serializePinLockoutState(state: PinLockoutState): string {
  return JSON.stringify(state);
}
