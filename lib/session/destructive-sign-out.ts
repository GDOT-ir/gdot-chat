import { isOfflineToken } from "@/lib/session/auth-store";
import type { IPendingRevokeStore } from "@/lib/session/pending-revoke-store";

/**
 * SEC-04 destructive logout. Everything this account left on the phone is removed so the next
 * account (or the next person holding the phone) starts from nothing:
 *
 *  1. (caller) the user confirmed the warning
 *  2. server logout, best-effort — offline / error → the refresh token is queued for later revoke
 *  3. stop sync (SignalR + polling) — 4. delete the SQLCipher DB (closes it first) and wipe the KEK
 *  5. delete the media vault (.genc files, plaintext temps, native playback keys)
 *  6. clear SecureStore tokens + identity — 7. reset every zustand store (and its persisted copy)
 *  8. reset in-memory service state and lock the app
 *
 * Every step runs even if an earlier one failed; failures are reported, never swallowed silently.
 * Wiping the KEK alone already makes a DB that could not be deleted unreadable, and the next login
 * (no KEK) deletes any leftover DB file before creating a new one.
 */
export type DestructiveSignOutDeps = {
  authApi: { logout(): Promise<void> };
  authStore: { getRefreshToken(): Promise<string | null>; clear(): Promise<void> };
  pendingRevokes: IPendingRevokeStore;
  stopSync: () => Promise<void>;
  db: { deleteDatabase(): Promise<void> };
  kekManager: { wipeKek(): Promise<void> };
  wipeMedia: () => Promise<unknown>;
  resetStores: () => Promise<void>;
  resetMemory?: () => void | Promise<void>;
  lockApp?: () => void;
  /** Server logout budget before falling back to the offline queue. */
  logoutTimeoutMs?: number;
};

export type ServerLogoutOutcome = "revoked" | "queued" | "no-session";

export type DestructiveSignOutResult = {
  server: ServerLogoutOutcome;
  failures: { step: string; error: string }[];
};

export const DESTRUCTIVE_SIGN_OUT_STEPS = [
  "stop-sync",
  "delete-database",
  "wipe-kek",
  "wipe-media",
  "clear-secure-store",
  "reset-stores",
  "reset-memory",
  "lock",
] as const;

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}

export async function destructiveSignOut(deps: DestructiveSignOutDeps): Promise<DestructiveSignOutResult> {
  const failures: DestructiveSignOutResult["failures"] = [];

  // Read the refresh token first: a failed logout may clear the AuthStore on its way out.
  let refreshToken: string | null = null;
  try {
    refreshToken = await deps.authStore.getRefreshToken();
  } catch {
    refreshToken = null;
  }

  let server: ServerLogoutOutcome = "no-session";
  if (refreshToken && !isOfflineToken(refreshToken)) {
    try {
      await withTimeout(deps.authApi.logout(), deps.logoutTimeoutMs ?? 10_000);
      server = "revoked";
    } catch {
      // Offline, timeout or server error: replay later (flushPendingRevokes drops dead tokens).
      try {
        await deps.pendingRevokes.add(refreshToken);
        server = "queued";
      } catch (e) {
        failures.push({ step: "queue-revoke", error: String(e) });
      }
    }
  }

  const step = async (name: (typeof DESTRUCTIVE_SIGN_OUT_STEPS)[number], fn: () => unknown) => {
    try {
      await fn();
    } catch (e) {
      failures.push({ step: name, error: e instanceof Error ? e.message : String(e) });
    }
  };

  await step("stop-sync", deps.stopSync);
  await step("delete-database", () => deps.db.deleteDatabase());
  await step("wipe-kek", () => deps.kekManager.wipeKek());
  await step("wipe-media", deps.wipeMedia);
  await step("clear-secure-store", () => deps.authStore.clear());
  await step("reset-stores", deps.resetStores);
  await step("reset-memory", () => deps.resetMemory?.());
  await step("lock", () => deps.lockApp?.());

  return { server, failures };
}
