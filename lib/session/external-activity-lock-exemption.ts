/**
 * Bounded "do not lock for this system prompt" for the app's OWN prompts that send it to the
 * background for one round trip: the microphone / camera permission dialog now, the gallery /
 * camera / document picker later. Wrap exactly the call that opens the prompt:
 *
 *   const res = await withExternalActivityLockExemption(() => requestRecordingPermissionsAsync());
 *
 * The rules (enforced by AutoLockController.beginExternalActivity, see lib/session/auto-lock.ts):
 * only while the app is unlocked, one background round trip, a hard cap (default 30 s), a second
 * background locks as usual. Not an app entry point: nothing outside the app's own JS can call it
 * (no deep link, notification or intent reaches this module).
 */
import { EXTERNAL_ACTIVITY_MAX_MS } from "@/lib/session/auto-lock";

export type ExternalActivityHost = {
  beginExternalActivity(opts?: { maxMs?: number }): (() => void) | null;
};

let host: ExternalActivityHost | null = null;

/** The app lock provider registers its controller here (and removes it on unmount). */
export function setExternalActivityHost(next: ExternalActivityHost | null): void {
  host = next;
}

export function clearExternalActivityHost(current: ExternalActivityHost): void {
  if (host === current) host = null;
}

/**
 * Runs `fn` (which opens a system prompt). While the app is locked, or before a host is
 * registered, `fn` still runs but without any exemption (so a background locks as usual).
 * The exemption is always ended in `finally`.
 */
export async function withExternalActivityLockExemption<T>(
  fn: () => Promise<T> | T,
  opts: { maxMs?: number } = {},
): Promise<T> {
  const settle = host?.beginExternalActivity({ maxMs: opts.maxMs ?? EXTERNAL_ACTIVITY_MAX_MS }) ?? null;
  try {
    return await fn();
  } finally {
    settle?.();
  }
}
