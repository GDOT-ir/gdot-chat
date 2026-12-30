/**
 * Minimal development-only logger.
 *
 * In release builds (__DEV__ === false), every method is a strict no-op so
 * device logs (Android logcat / iOS Console) never receive ids, error details,
 * or timing lines.
 */

function isDevBuild(): boolean {
  if (typeof __DEV__ !== "undefined" && __DEV__) return true;
  return (globalThis as { __DEV__?: unknown }).__DEV__ === true;
}

export function devLog(...args: unknown[]): void {
  if (!isDevBuild()) return;
  console.log(...args);
}

export function devWarn(...args: unknown[]): void {
  if (!isDevBuild()) return;
  console.warn(...args);
}

export function devError(...args: unknown[]): void {
  if (!isDevBuild()) return;
  console.error(...args);
}
