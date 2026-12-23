import type { DeferredHandle } from "./deferred-handle";

export type { DeferredHandle };

/** Upper bound: a never-ending frame loop must not postpone the deferred work forever. */
const MAX_DEFER_MS = 2500;

/**
 * React Native: wait for the next paint frame plus a macrotask hop (replacement for
 * `InteractionManager`, removed in React Native 0.88), bounded by {@link MAX_DEFER_MS}.
 * See {@link ./after-interactions.ts}.
 */
export function runAfterInteractions(task: () => void): DeferredHandle {
  let done = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const run = () => {
    if (done) return;
    done = true;
    clearTimeout(fallback);
    if (timer !== null) clearTimeout(timer);
    task();
  };
  const fallback = setTimeout(run, MAX_DEFER_MS);
  const rafId = requestAnimationFrame(() => {
    if (done) return;
    timer = setTimeout(run, 0);
  });
  return {
    cancel() {
      done = true;
      cancelAnimationFrame(rafId);
      clearTimeout(fallback);
      if (timer !== null) clearTimeout(timer);
    },
  };
}
