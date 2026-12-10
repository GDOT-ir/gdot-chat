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
import { resetAllStores } from "@/stores/reset-all-stores";

type AuthContextValue = {
  isLoading: boolean;
  isLoggedIn: boolean;
  refresh: () => Promise<void>;
  /**
   * SEC-04 destructive logout: revokes this device on the server (or queues it when offline) and
   * deletes everything local — DB, KEK, media, tokens, stores. Callers must confirm with the user first.
   */
  signOut: () => Promise<DestructiveSignOutResult>;
};

/** The destructive logout wired to the real app services (also used by the attempt-limit wipe). */
function signOutDeps(services: AppServices): DestructiveSignOutDeps {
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
      clear: async () => {
        await services.authStore.clear();
        await forgetRemovalIdentity();
      },
    },
    pendingRevokes: services.pendingRevokes,
    stopSync: () => services.syncService.stop(),
    db: services.db,
    kekManager: services.kekManager,
    hardwareKeys: services.hardwareKeys,
    wipeMedia: async () => {
      await services.mediaVault.wipeAll();
      await wipeMediaPlaybackTemp();
    },
    resetStores: async () => {
      await resetAllStores();
      await clearLegacyAsyncStorage();
    },
    resetMemory: () => {
      services.groupSenderKeyService.resetLocalState();
      services.cryptoKeyStore.forgetCachedIdentityKey();
      services.kekManager.clearCachedPassphrase();
      clearPendingAppPinAuth();
    },
    lockApp: () => services.appLockStore.lock(),
  };
}

/** Wire the destructive logout to the real app services. */
export function signOutApp(services: AppServices): Promise<DestructiveSignOutResult> {
  return destructiveSignOut(signOutDeps(services));
}

/** Round 3: the wipe after the Nth wrong app PIN (KekManager already destroyed the DB key). */
export function wipeAppAfterFailedPins(services: AppServices): Promise<DestructiveSignOutResult> {
  return wipeAfterFailedPins(signOutDeps(services));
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
    // Replay any logout that could not reach the server earlier (best-effort, background;
    // runs on app start and after every login, independent of the current session).
    void flushPendingRevokes(pendingRevokes).catch(() => undefined);
  }, [authStore, pendingRevokes]);

  const signOut = useCallback(async () => {
    try {
      return await signOutApp(services);
    } finally {
      setIsLoggedIn(false);
    }
  }, [services]);

  useEffect(() => {
    void refresh().finally(() => setIsLoading(false));
  }, [refresh]);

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
    if (!isLoggedIn && !inAuth) {
      router.replace("/(auth)/login" as Href);
    } else if (isLoggedIn && inAuth) {
      router.replace("/lock" as Href);
    }
  }, [isLoading, isLoggedIn, segments, router]);

  return (
    <AuthContext.Provider value={{ isLoading, isLoggedIn, refresh, signOut }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth requires AuthProvider");
  return ctx;
}
