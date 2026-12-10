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
 *  - External-activity exemption (beginExternalActivity): the app's OWN system prompts (the
 *    microphone / camera permission dialog, later the gallery / camera / document picker) send
 *    the app to the background for one round trip. That one trip is not a lock reason, but only
 *    while the app is unlocked, only once, and only up to a hard cap (see below). Separate from
 *    the isSuppressed counter, which the biometric prompt and the auth screens use.
 */
import type { LockoutClock, LockoutTime } from "@/lib/crypto/pin-lockout";

export type AutoLockAppState = "active" | "background" | "inactive" | "unknown" | "extension";

/** Default hard cap of one external-activity exemption (the prompt may stay open this long). */
export const EXTERNAL_ACTIVITY_MAX_MS = 30_000;
/** Nobody can ask for a longer exemption than this. */
export const EXTERNAL_ACTIVITY_CEILING_MS = 120_000;
/**
 * After the prompt's promise settled (or the app returned), the exemption lives a little longer:
 * the permission result and the AppState events cross the bridge in either order.
 */
export const EXTERNAL_ACTIVITY_MARGIN_MS = 500;

type ExternalActivity = {
  startedAt: LockoutTime;
  maxMs: number;
  /** The one background it was allowed to cover has happened. */
  backgrounded: boolean;
  /** ...and the app came back to "active". */
  returned: boolean;
  /** The caller's prompt promise settled. */
  settled: boolean;
  capHandle: unknown;
  marginHandle: unknown;
};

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
  private readonly externals = new Set<ExternalActivity>();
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
    this.endAllExternal();
    this.cancelIdle();
  }

  /**
   * The app is about to open one of its own system prompts (permission dialog, picker).
   * Returns `settle` (idempotent; call it in a `finally`), or null when no exemption was granted
   * because the app is locked. Everything about the exemption is bounded:
   *  - it covers ONE background -> active round trip (a second background locks as usual);
   *  - if the app is back after more than `maxMs` since this call, it locks on return; if the app
   *    is still away when `maxMs` passes (timers that run in the background), it locks then;
   *  - it ends `EXTERNAL_ACTIVITY_MARGIN_MS` after the later of "settled" and "returned", at the
   *    latest at `maxMs`; locking ends it at once.
   */
  beginExternalActivity(opts: { maxMs?: number } = {}): (() => void) | null {
    if (!this.deps.isUnlocked()) return null;
    const asked = opts.maxMs;
    const maxMs =
      typeof asked === "number" && Number.isFinite(asked) && asked > 0
        ? Math.min(asked, EXTERNAL_ACTIVITY_CEILING_MS)
        : EXTERNAL_ACTIVITY_MAX_MS;
    const ex: ExternalActivity = {
      startedAt: this.deps.clock(),
      maxMs,
      backgrounded: false,
      returned: false,
      settled: false,
      capHandle: null,
      marginHandle: null,
    };
    ex.capHandle = this.setTimer(() => this.onExternalCap(ex), maxMs);
    this.externals.add(ex);
    return () => {
      if (ex.settled) return;
      ex.settled = true;
      this.maybeScheduleExternalEnd(ex);
    };
  }

  /** True while at least one external-activity exemption is open (for tests / diagnostics). */
  get hasExternalActivity(): boolean {
    return this.externals.size > 0;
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
    const exempt = this.claimExternalBackground();
    if (exempt && this.timeoutMs === 0) return;
    if (this.timeoutMs === 0) {
      this.deps.lock();
      return;
    }
    this.backgroundedAt = this.deps.clock();
  }

  /** Marks every still-fresh exemption as having used its one background. */
  private claimExternalBackground(): boolean {
    const now = this.deps.clock();
    let claimed = false;
    for (const ex of this.externals) {
      if (ex.backgrounded || this.externalExpired(ex, now)) continue;
      ex.backgrounded = true;
      claimed = true;
    }
    return claimed;
  }

  private externalExpired(ex: ExternalActivity, now: LockoutTime): boolean {
    const elapsed = now.mono - ex.startedAt.mono;
    return ex.startedAt.bootId !== now.bootId || elapsed < 0 || elapsed > ex.maxMs;
  }

  private maybeScheduleExternalEnd(ex: ExternalActivity): void {
    if (!this.externals.has(ex) || ex.marginHandle !== null) return;
    // Settled, and either the background never came or the app is back: end after the margin.
    if (!ex.settled || (ex.backgrounded && !ex.returned)) return;
    ex.marginHandle = this.setTimer(() => this.endExternal(ex), EXTERNAL_ACTIVITY_MARGIN_MS);
  }

  private onExternalCap(ex: ExternalActivity): void {
    ex.capHandle = null;
    if (!this.externals.has(ex)) return;
    // Still away from the app when the cap runs out: lock now.
    if (ex.backgrounded && !ex.returned && this.deps.isUnlocked()) {
      this.endAllExternal();
      this.deps.lock();
      return;
    }
    this.endExternal(ex);
  }

  private endExternal(ex: ExternalActivity): void {
    if (ex.capHandle !== null) this.clearTimer(ex.capHandle);
    if (ex.marginHandle !== null) this.clearTimer(ex.marginHandle);
    ex.capHandle = null;
    ex.marginHandle = null;
    this.externals.delete(ex);
  }

  private endAllExternal(): void {
    for (const ex of [...this.externals]) this.endExternal(ex);
  }

  private onActive(): void {
    this.active = true;
    const stamp = this.backgroundedAt;
    this.backgroundedAt = null;
    if (!this.deps.isUnlocked()) return;
    const now = this.deps.clock();
    // Back from an exempted prompt: over the hard cap -> lock. Otherwise that round trip is done.
    let overCap = false;
    for (const ex of [...this.externals]) {
      if (!ex.backgrounded || ex.returned) continue;
      ex.returned = true;
      if (this.externalExpired(ex, now)) overCap = true;
      else this.maybeScheduleExternalEnd(ex);
    }
    if (overCap) {
      this.endAllExternal();
      this.deps.lock();
      return;
    }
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
