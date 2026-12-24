import { isOfflineToken } from "@/lib/session/auth-store";
import type { IPendingRevokeStore } from "@/lib/session/pending-revoke-store";
import { clearCrashReports } from "@/lib/telemetry/crash-reporter";
import { clearAccountExportCache } from "@/lib/account/account-export-io";

/**
 * SEC-04 destructive logout. Everything this account left on the phone is removed so the next
 * account (or the next person holding the phone) starts from nothing:
 *
 *  1. (caller) the user confirmed the warning
 *  1b. signed self-removal, best-effort (step 11): the device signs a list without itself so the
 *     signed list and contacts learn it left; skipped when it is the only device / still pending
 *  2. server logout, best-effort — offline / error → the refresh token is queued for later revoke
 *  3. stop sync (SignalR + polling) — 4. delete the SQLCipher DB (closes it first) and wipe the KEK
 *     … and delete the device-bound hardware keys (identity wrap key, DSK)
 *  5. delete the media vault (.genc files, plaintext temps, native playback keys)
  5b. SEC-18: delete saved crash reports, their encrypted blob, and the crash-log key
  5c. SEC-27: delete plaintext GDPR export temp files left in the app cache
 *  6. clear SecureStore tokens + identity — 7. reset every zustand store (and its persisted copy)
 *  8. reset in-memory service state and lock the app
 *
 * Every step runs even if an earlier one failed; failures are reported, never swallowed silently.
 * Wiping the KEK alone already makes a DB that could not be deleted unreadable, and the next login
 * (no KEK) deletes any leftover DB file before creating a new one.
 */
export type DestructiveSignOutDeps = {
  authApi: { logout(): Promise<void> };
  /** Step 11: DSK-signed removal of this device from its own list (best effort, bounded). */
  signSelfRemoval?: () => Promise<unknown>;
  authStore: { getRefreshToken(): Promise<string | null>; isLoggedIn?: () => Promise<boolean>; clear(): Promise<void> };
  pendingRevokes: IPendingRevokeStore;
  stopSync: () => Promise<void>;
  db: { deleteDatabase(): Promise<void> };
  kekManager: { wipeKek(): Promise<void> };
  /** Device-bound keys (identity wrap key, DSK): deleted so nothing this account made survives. */
  hardwareKeys?: { deleteAll(): Promise<void> };
  wipeMedia: () => Promise<unknown>;
  resetStores: () => Promise<void>;
  resetMemory?: () => void | Promise<void>;
  lockApp?: () => void;
  /** SEC-18: erase saved crash reports + their encryption key (default: the app crash reporter). */
  clearCrashReports?: () => Promise<void>;
  /** SEC-27: erase plaintext account-export temp files (default: clearAccountExportCache). */
  clearAccountExports?: () => Promise<void>;
  /** Server logout budget before falling back to the offline queue. */
  logoutTimeoutMs?: number;
};

export type ServerLogoutOutcome = "revoked" | "queued" | "no-session";

export type DestructiveSignOutResult = {
  server: ServerLogoutOutcome;
  /** What signSelfRemoval returned (or "error" / "skipped"); absent when not wired. */
  selfRemoval?: string;
  failures: { step: string; error: string }[];
};

export const DESTRUCTIVE_SIGN_OUT_STEPS = [
  "stop-sync",
  "delete-database",
  "wipe-kek",
  "delete-hardware-keys",
  "wipe-media",
  "clear-crash-reports",
  "clear-account-exports",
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

  let selfRemoval: string | undefined;
  const online = !!refreshToken && !isOfflineToken(refreshToken);
  let hasSession = online;
  if (!hasSession && deps.authStore.isLoggedIn) {
    try {
      hasSession = await deps.authStore.isLoggedIn();
    } catch {
      hasSession = false;
    }
  }
  // DSK-signed self-removal works while locked (wrong-PIN / duress wipe) even though the full
  // refresh token is KEK-encrypted and unreadable after KEK destruction.
  if (deps.signSelfRemoval) {
    if (!hasSession) selfRemoval = "skipped";
    else {
      try {
        selfRemoval = String(await withTimeout(deps.signSelfRemoval(), deps.logoutTimeoutMs ?? 10_000));
      } catch {
        selfRemoval = "error";
      }
    }
  }

  let server: ServerLogoutOutcome = "no-session";
  // An accepted signed removal already revoked this device's tokens server-side.
  if (selfRemoval === "signed") server = "revoked";
  else if (online && refreshToken) {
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
  await step("delete-hardware-keys", () => deps.hardwareKeys?.deleteAll());
  await step("wipe-media", deps.wipeMedia);
  await step("clear-crash-reports", () => (deps.clearCrashReports ?? clearCrashReports)());
  await step("clear-account-exports", () => (deps.clearAccountExports ?? clearAccountExportCache)());
  await step("clear-secure-store", () => deps.authStore.clear());
  await step("reset-stores", deps.resetStores);
  await step("reset-memory", () => deps.resetMemory?.());
  await step("lock", () => deps.lockApp?.());

  return selfRemoval === undefined ? { server, failures } : { server, selfRemoval, failures };
}
