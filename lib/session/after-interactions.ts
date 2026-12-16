/**
 * Run non-urgent work once the current UI transition / interactions have settled, so a burst of
 * background work right after unlock cannot sit in front of the user's taps.
 *
 * This is the platform-neutral version (Node, vitest, web): a macrotask hop. The React Native
 * build ({@link ./after-interactions.native.ts}) waits for `InteractionManager` instead.
 *
 * The returned handle cancels a task that has not started yet; cancelling after it ran is a no-op.
 */
import type { DeferredHandle } from "./deferred-handle";

export type { DeferredHandle };

export function runAfterInteractions(task: () => void): DeferredHandle {
  let done = false;
  const timer = setTimeout(() => {
    if (done) return;
    done = true;
    task();
  }, 0);
  return {
    cancel() {
      done = true;
      clearTimeout(timer);
    },
  };
}
