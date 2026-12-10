/**
 * Phase 2 round 5: when the app locks itself. Pure logic (clock, timers, lock callback injected)
 * so the timeout matrix is testable without a device.
 *
 *  - Leaving the app (AppState "background"): timeout 0 → lock now; else remember the monotonic
 *    time and decide when the app comes back. Coming back after the timeout, after a reboot
 *    (other boot id) or with a clock that went backwards → locked. JS timers do not run in the
 *    background, so the check is on return.
 *  - A background that happens while an OS sheet is open (suppressed: fingerprint prompt,
 *    pickers) is ignored, as before round 5.
 *  - Optional idle lock: no touch for `idleMs` while the app is open. Time spent in the
 *    background counts as idle. Typing on the soft keyboard is not a touch on the app, so
 *    showing the keyboard and (throttled) typing in the app's text inputs count as activity.
 *  - "inactive" (iOS control centre, prompts) never locks and never starts the timer.
 */
import type { LockoutClock, LockoutTime } from "@/lib/crypto/pin-lockout";

export type AutoLockAppState = "active" | "background" | "inactive" | "unknown" | "extension";

export type AutoLockDeps = {
  /** Monotonic clock (changing the system time cannot move it). */
  clock: LockoutClock;
  lock: () => void;
  isUnlocked: () => boolean;
  /** An OS sheet / picker is open (begin/endSuppressBackgroundLock). */
  isSuppressed: () => boolean;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
};

export class AutoLockController {
  private timeoutMs = 0;
  private idleMs = 0;
  private backgroundedAt: LockoutTime | null = null;
  /** A PIN unlock is running (the app is still locked). */
  private unlocking = false;
  /** The app left the foreground while that unlock was running; judged when it finishes. */
  private backgroundDuringUnlock: LockoutTime | null = null;
  private lastActivity: LockoutTime;
  private idleHandle: unknown = null;
  private active = true;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (h: unknown) => void;

  constructor(private readonly deps: AutoLockDeps) {
    this.setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = deps.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
    this.lastActivity = deps.clock();
  }

  setPrefs(p: { timeoutMs: number; idleMs: number }): void {
    this.timeoutMs = p.timeoutMs;
    this.idleMs = p.idleMs;
    this.armIdle();
  }

  /** An unlock (PIN) starts: a background during it is remembered (SEC-15), not ignored. */
  beginUnlock(): void {
    this.unlocking = true;
    this.backgroundDuringUnlock = null;
  }

  /** The unlock failed or was discarded. */
  endUnlock(): void {
    this.unlocking = false;
    this.backgroundDuringUnlock = null;
  }

  /**
   * The user unlocked: the idle clock starts now. If the app was in the background while the
   * unlock ran, the normal rule applies to that time away (Immediately → locked again at once).
   */
  onUnlocked(): void {
    const away = this.backgroundDuringUnlock;
    this.unlocking = false;
    this.backgroundDuringUnlock = null;
    this.backgroundedAt = null;
    const now = this.deps.clock();
    this.lastActivity = now;
    if (away) {
      if (this.timeoutMs === 0) return this.deps.lock();
      if (!this.active) {
        this.backgroundedAt = away;
        return;
      }
      if (away.bootId !== now.bootId || now.mono - away.mono < 0 || now.mono - away.mono >= this.timeoutMs) return this.deps.lock();
    }
    this.armIdle();
  }

  /** The app locked (by any cause): nothing left to time. */
  onLocked(): void {
    this.backgroundedAt = null;
    this.cancelIdle();
  }

  onTouch(): void {
    if (!this.deps.isUnlocked()) return;
    this.lastActivity = this.deps.clock();
  }

  onAppState(state: AutoLockAppState): void {
    if (state === "background") return this.onBackground();
    if (state === "active") return this.onActive();
    // inactive / unknown / extension: no decision.
  }

  private onBackground(): void {
    this.active = false;
    this.cancelIdle();
    if (!this.deps.isUnlocked()) {
      if (this.unlocking && !this.deps.isSuppressed()) this.backgroundDuringUnlock = this.deps.clock();
      return;
    }
    if (this.deps.isSuppressed()) return;
    if (this.timeoutMs === 0) {
      this.deps.lock();
      return;
    }
    this.backgroundedAt = this.deps.clock();
  }

  private onActive(): void {
    this.active = true;
    const stamp = this.backgroundedAt;
    this.backgroundedAt = null;
    if (!this.deps.isUnlocked()) return;
    const now = this.deps.clock();
    if (stamp && !this.deps.isSuppressed()) {
      const elapsed = now.mono - stamp.mono;
      if (stamp.bootId !== now.bootId || elapsed < 0 || elapsed >= this.timeoutMs) {
        this.deps.lock();
        return;
      }
    }
    if (this.idleMs > 0 && !this.deps.isSuppressed()) {
      const idle = now.mono - this.lastActivity.mono;
      if (this.lastActivity.bootId !== now.bootId || idle < 0 || idle >= this.idleMs) {
        this.deps.lock();
        return;
      }
    }
    this.armIdle();
  }

  private cancelIdle(): void {
    if (this.idleHandle !== null) this.clearTimer(this.idleHandle);
    this.idleHandle = null;
  }

  private armIdle(delay?: number): void {
    this.cancelIdle();
    if (this.idleMs <= 0 || !this.active || !this.deps.isUnlocked()) return;
    this.idleHandle = this.setTimer(() => this.onIdleTimer(), delay ?? this.idleMs);
  }

  private onIdleTimer(): void {
    this.idleHandle = null;
    if (!this.deps.isUnlocked() || this.idleMs <= 0 || !this.active) return;
    if (this.deps.isSuppressed()) return this.armIdle();
    const now = this.deps.clock();
    const idle = now.bootId === this.lastActivity.bootId ? now.mono - this.lastActivity.mono : this.idleMs;
    if (idle >= this.idleMs || idle < 0) {
      this.deps.lock();
      return;
    }
    this.armIdle(this.idleMs - idle);
  }
}
