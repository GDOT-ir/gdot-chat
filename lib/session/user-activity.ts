/**
 * Phase 2 round 5: user activity that the touch-capture wrapper cannot see — mainly typing on
 * the soft keyboard (the keys are not touches on the app). Text inputs report here; the app
 * lock provider subscribes and resets the idle lock. Throttled: at most one report per
 * `intervalMs` reaches the listeners (the shortest idle lock is 2 minutes, so a few seconds of
 * slack do not matter), so a keystroke costs a clock read.
 */
export const USER_ACTIVITY_THROTTLE_MS = 5_000;

export class UserActivity {
  private listeners = new Set<() => void>();
  private last = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly intervalMs: number = USER_ACTIVITY_THROTTLE_MS,
    private readonly now: () => number = () => (typeof performance !== "undefined" ? performance.now() : Date.now()),
  ) {}

  report(): void {
    const t = this.now();
    if (t - this.last < this.intervalMs && t >= this.last) return;
    this.last = t;
    for (const l of this.listeners) {
      try {
        l();
      } catch {
        /* a listener must not break typing */
      }
    }
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }
}

export const userActivity = new UserActivity();
export const reportUserActivity = (): void => userActivity.report();
