import { InteractionManager } from "react-native";

import type { DeferredHandle } from "./deferred-handle";

export type { DeferredHandle };

/** Upper bound: a never-ending animation must not postpone the deferred work forever. */
const MAX_DEFER_MS = 2500;

/**
 * React Native: run after pending animations / interactions (`InteractionManager`), but never
 * later than {@link MAX_DEFER_MS}. See {@link ./after-interactions.ts}.
 */
export function runAfterInteractions(task: () => void): DeferredHandle {
  let done = false;
  const run = () => {
    if (done) return;
    done = true;
    clearTimeout(fallback);
    task();
  };
  const fallback = setTimeout(run, MAX_DEFER_MS);
  // The returned InteractionManager handle is deliberately not cancelled: cancelling a pending
  // task there wedges the task queue (jest hangs). `done` makes the late callback a no-op instead.
  InteractionManager.runAfterInteractions(run);
  return {
    cancel() {
      done = true;
      clearTimeout(fallback);
    },
  };
}
