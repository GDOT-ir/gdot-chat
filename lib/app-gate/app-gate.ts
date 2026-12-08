/**
 * Step 11: app-wide blocking states, shown full screen by <AppGate> (components/app-gate.tsx).
 *  - UPGRADE_REQUIRED: the server answered 426 (this app is older than Client:MinVersion).
 *  - KT_KEY_MISSING: a release build without a pinned key-transparency key (decision: required in
 *    release builds; debug builds may run without KT checks).
 * Plain module state + listeners so the HTTP layer can raise it without React.
 */
export type AppGateState =
  | { kind: "OK" }
  | { kind: "UPGRADE_REQUIRED"; minVersion: string | null }
  | { kind: "KT_KEY_MISSING" };

type Listener = (s: AppGateState) => void;

let state: AppGateState = { kind: "OK" };
const listeners = new Set<Listener>();

export function getAppGateState(): AppGateState {
  return state;
}

export function subscribeAppGate(l: Listener): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}

function set(next: AppGateState): void {
  state = next;
  for (const l of [...listeners]) l(next);
}

/** Called by httpFetch on a 426; the body is `{ "error": "UPGRADE_REQUIRED", "minVersion": "0.2.0" }`. */
export function markUpgradeRequired(bodyText: string): void {
  let minVersion: string | null = null;
  try {
    const parsed = JSON.parse(bodyText) as { minVersion?: unknown };
    if (typeof parsed.minVersion === "string") minVersion = parsed.minVersion;
  } catch {
    /* not JSON: still an upgrade */
  }
  if (state.kind !== "UPGRADE_REQUIRED" || state.minVersion !== minVersion) set({ kind: "UPGRADE_REQUIRED", minVersion });
}

/** Release builds refuse to run without the pinned KT key. Returns the decoded state. */
export function checkKtKeyConfigured(ktPublicKeyBase64: string | null, isDev: boolean): AppGateState {
  if (!isDev && !ktPublicKeyBase64) {
    if (state.kind === "OK") set({ kind: "KT_KEY_MISSING" });
  }
  return state;
}

/** Tests only. */
export function resetAppGateForTests(): void {
  state = { kind: "OK" };
  listeners.clear();
}
