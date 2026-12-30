import { type Href, useRouter, useSegments } from "expo-router";
import { Alert } from "react-native";
import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
} from "react";

import { clearPendingAppPinAuth } from "@/lib/auth/pending-app-pin-auth";
import { clearLegacyAsyncStorage } from "@/lib/db/clear-legacy-storage";
import { clearLegacySealedSenderAsyncStorage } from "@/lib/db/sealed-sender-store";
import { safeRouteGate } from "@/lib/navigation/safe-route-gate";
import { wipeMediaPlaybackTemp } from "@/lib/media/chunk-file";
import type { AppServices } from "@/lib/services/app-services";
import { useAppServices } from "@/lib/services/app-services-context";
import { forgetRemovalIdentity, resolveRemovalIdentity, wipeAfterFailedPins } from "@/lib/session/attempt-wipe";
import {
  destructiveSignOut,
  type DestructiveSignOutDeps,
  type DestructiveSignOutResult,
} from "@/lib/session/destructive-sign-out";
import { flushPendingRevokes } from "@/lib/session/pending-revoke-store";
import { wipeIfRemoved } from "@/lib/session/removed-device-wipe";
import { signSelfRemoval } from "@/lib/identity/account-recovery";
import { PROFILE_KEY_ALIASES } from "@/lib/identity/hardware-keys";
import { activeProfileId, isDefaultProfileActive, profileRegistry } from "@/lib/servers/active-profile";
import { wipeOtherProfiles } from "@/lib/servers/profile-wipe";
import { profileWipeIo } from "@/lib/servers/profile-wipe-io";
import { restartApp } from "@/lib/servers/runtime";
import { resetAccountStores, resetAllStores } from "@/stores/reset-all-stores";

type AuthContextValue = {
  isLoading: boolean;
  isLoggedIn: boolean;
  refresh: () => Promise<void>;
  /**
   * SEC-04 destructive logout: revokes this device on the server (or queues it when offline) and
   * deletes everything local — DB, KEK, media, tokens, stores. Callers must confirm with the user first.
   */
  signOut: () => Promise<DestructiveSignOutResult>;
  /**
   * SEC-22: wipes local state after DELETE /v1/accounts/me already succeeded on the server.
   * Skips self-removal and server logout (all server tokens/devices are already gone).
   */
  completeAccountDeletion?: () => Promise<DestructiveSignOutResult>;
};

/**
 * Round 4: "profile" — sign out of this server only (other server profiles stay: the shared app
 * lock and its keys are kept, only this profile's account keys, database, media and tokens go);
 * "all" — the classic full wipe (only profile, wrong-PIN limit, duress PIN).
 */
export type WipeScope = "profile" | "all";

async function otherProfilesExist(): Promise<boolean> {
  try {
    const s = await profileRegistry().read();
    const me = activeProfileId();
    return !!s && s.profiles.some((p) => p.id !== me);
  } catch {
    return false;
  }
}

/** The destructive logout wired to the real app services (also used by the attempt-limit wipe). */
function signOutDeps(services: AppServices, scope: WipeScope = "all"): DestructiveSignOutDeps {
  const profileOnly = scope === "profile";
  return {
    authApi: services.authApi,
    signSelfRemoval: async () => {
      // Works while locked too (wrong-PIN wipe): falls back to the copy remembered at unlock.
      const own = await resolveRemovalIdentity({ isDbOpen: () => services.db.isOpen(), ownIdentityStore: services.ownIdentityStore });
      if (!own) return "not-listed";
      return signSelfRemoval({
        own,
        accountsApi: services.accountsApi,
        hardwareKeys: services.hardwareKeys,
        deviceListStore: services.deviceListStore,
      });
    },
    authStore: {
      getRefreshToken: () => services.authStore.getRefreshToken(),
      isLoggedIn: () => services.authStore.isLoggedIn(),
      clear: async () => {
        await services.authStore.clear();
        await forgetRemovalIdentity();
      },
    },
    pendingRevokes: services.pendingRevokes,
    stopSync: async () => {
      await services.notificationRouteStore?.clear().catch(() => undefined);
      await services.pirStatusService?.teardownOnSignOut().catch(() => undefined);
      await services.pushController.stopAndClear().catch(() => undefined);
      await services.syncService.stop();
    },
    db: services.db,
    // The app-lock key is shared by every profile: only a full wipe destroys it.
    kekManager: profileOnly ? { wipeKek: async () => undefined } : services.kekManager,
    hardwareKeys: profileOnly ? { deleteAll: () => services.hardwareKeys.deleteAll(PROFILE_KEY_ALIASES) } : services.hardwareKeys,
    wipeMedia: async () => {
      await services.mediaVault.wipeAll();
      await services.profilePhotoService?.wipeAll?.();
      await wipeMediaPlaybackTemp();
    },
    resetStores: async () => {
      if (profileOnly) {
        await resetAccountStores();
        await clearLegacySealedSenderAsyncStorage(activeProfileId());
        return;
      }
      await resetAllStores();
      await clearLegacyAsyncStorage();
    },
    resetMemory: () => {
      services.groupSenderKeyService.resetLocalState();
      services.cryptoKeyStore.forgetCachedIdentityKey();
      services.kekManager.clearCachedPassphrase();
      services.removalCosignService?.reset();
      services.messageNotificationCoordinator?.reset();
      services.sealedSenderService?.resetMemory();
      services.mediaTransfer?.clearAnonymousUploadTokens?.();
      safeRouteGate.clearPending();
      clearPendingAppPinAuth();
    },
    lockApp: () => services.appLockStore.lock(),
  };
}

/** Wire the destructive logout to the real app services (this profile only when others exist). */
export async function signOutApp(services: AppServices): Promise<DestructiveSignOutResult> {
  const scope: WipeScope = (await otherProfilesExist()) ? "profile" : "all";
  const result = await destructiveSignOut(signOutDeps(services, scope));
  await services.profiles?.markAccountGone(activeProfileId()).catch(() => undefined);
  return result;
}

/** SEC-22: local-only wipe after the server confirmed permanent account deletion. */
export async function completeAccountDeletionApp(services: AppServices): Promise<DestructiveSignOutResult> {
  const scope: WipeScope = (await otherProfilesExist()) ? "profile" : "all";
  const baseDeps = signOutDeps(services, scope);
  const result = await destructiveSignOut({
    ...baseDeps,
    signSelfRemoval: undefined,
    authApi: { logout: async () => undefined },
  });
  await services.profiles?.markAccountGone(activeProfileId()).catch(() => undefined);
  return result;
}

/**
 * Round 3: the wipe after the Nth wrong app PIN (KekManager already destroyed the DB key).
 * Round 4 decision 5: this (and the duress PIN) erases EVERY server profile on the phone.
 */
export async function wipeAppAfterFailedPins(services: AppServices): Promise<DestructiveSignOutResult> {
  const result = await wipeAfterFailedPins(signOutDeps(services, "all"));
  try {
    const reg = profileRegistry();
    const s = await reg.read();
    const ids = s ? [...s.knownIds, ...s.profiles.map((p) => p.id)] : [];
    const others = await wipeOtherProfiles(ids, activeProfileId(), profileWipeIo(services.hardwareKeys));
    for (const f of others.failures) result.failures.push({ step: "wipe-other-profiles", error: f });
    await reg.clear();
  } catch (e) {
    result.failures.push({ step: "wipe-other-profiles", error: e instanceof Error ? e.message : String(e) });
  }
  // The next run must look like a fresh install (default server); restart off another profile.
  if (!isDefaultProfileActive()) {
    setTimeout(() => {
      if (!restartApp()) {
        Alert.alert(
          "Restart required",
          "Close the app completely and open it again to finish switching server profiles.",
        );
      }
    }, 300);
  }
  return result;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const services = useAppServices();
  const { authStore, pendingRevokes } = services;
  const [isLoading, setIsLoading] = useState(true);
  const [isLoggedIn, setIsLoggedIn] = useState(false);
  const router = useRouter();
  const segments = useSegments();

  const refresh = useCallback(async () => {
    const loggedIn = await authStore.isLoggedIn();
    setIsLoggedIn(loggedIn);
    // Round 4: this server profile now has an account on this phone (login screen offers "sign in here").
    if (loggedIn) void services.profiles.markAccountCreated().catch(() => undefined);
    // Replay any logout that could not reach the server earlier (best-effort, background;
    // runs on app start and after every login, independent of the current session).
    void flushPendingRevokes(pendingRevokes).catch(() => undefined);
  }, [authStore, pendingRevokes, services]);

  const signOut = useCallback(async () => {
    try {
      return await signOutApp(services);
    } finally {
      setIsLoggedIn(false);
    }
  }, [services]);

  const completeAccountDeletion = useCallback(async () => {
    try {
      return await completeAccountDeletionApp(services);
    } finally {
      setIsLoggedIn(false);
    }
  }, [services]);

  useEffect(() => {
    let alive = true;
    const run = async () => {
      try {
        const loggedIn = await authStore.isLoggedIn();
        if (alive) setIsLoggedIn(loggedIn);
        if (loggedIn) void services.profiles.markAccountCreated().catch(() => undefined);
        void flushPendingRevokes(pendingRevokes).catch(() => undefined);
      } finally {
        if (alive) setIsLoading(false);
      }
    };
    void run();
    return () => {
      alive = false;
    };
  }, [authStore, pendingRevokes, services]);

  // Round 3: the Nth wrong app PIN wipes the phone; afterwards it shows the first-launch screen.
  useEffect(() => {
    const kek = services.kekManager;
    // Round 4: the duress PIN runs the same silent wipe (the reason is deliberately ignored).
    kek.setAttemptLimitHandler?.(async () => {
      try {
        return await wipeAppAfterFailedPins(services);
      } finally {
        setIsLoggedIn(false);
      }
    });
    return () => kek.setAttemptLimitHandler?.(null);
  }, [services]);

  useEffect(() => {
    return authStore.onSessionExpired(() => {
      setIsLoggedIn(false);
      // Revoked from another phone / recovered elsewhere → wipe this phone (verified, step 10).
      void wipeIfRemoved({
        ownIdentityStore: services.ownIdentityStore,
        deviceListStore: services.deviceListStore,
        accountsApi: services.accountsApi,
        wipe: () => signOutApp(services),
      })
        .then((wiped) => {
          if (wiped) Alert.alert("This phone was removed", "Your account was removed from this phone from another device. Everything it stored here has been erased.");
        })
        .catch(() => undefined);
    });
  }, [authStore, services]);

  useEffect(() => {
    if (isLoading) return;
    const root = segments[0] as string | undefined;
    const inAuth = root === "(auth)";
    // Round 4: the server screens are reachable signed out too ("Use another server").
    const inServers = root === "servers" || root === "server-add" || root === "server-detail";
    if (!isLoggedIn && !inAuth && !inServers) {
      router.replace("/(auth)/login" as Href);
    } else if (isLoggedIn && inAuth) {
      router.replace("/lock" as Href);
    }
  }, [isLoading, isLoggedIn, segments, router]);

  return (
    <AuthContext.Provider value={{ isLoading, isLoggedIn, refresh, signOut, completeAccountDeletion }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth requires AuthProvider");
  return ctx;
}
