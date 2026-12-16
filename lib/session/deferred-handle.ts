/** A scheduled-but-not-yet-run task; `cancel()` after it ran is a no-op. */
export type DeferredHandle = { cancel(): void };
