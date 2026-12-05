import { type Href, useRouter, useSegments } from "expo-router";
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
import {
  destructiveSignOut,
  type DestructiveSignOutResult,
} from "@/lib/session/destructive-sign-out";
import { flushPendingRevokes } from "@/lib/session/pending-revoke-store";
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

/** Wire the destructive logout to the real app services. */
export function signOutApp(services: AppServices): Promise<DestructiveSignOutResult> {
  return destructiveSignOut({
    authApi: services.authApi,
    authStore: services.authStore,
    pendingRevokes: services.pendingRevokes,
    stopSync: () => services.syncService.stop(),
    db: services.db,
    kekManager: services.kekManager,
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
      services.kekManager.clearCachedPassphrase();
      clearPendingAppPinAuth();
    },
    lockApp: () => services.appLockStore.lock(),
  });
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

  useEffect(() => {
    return authStore.onSessionExpired(() => {
      setIsLoggedIn(false);
    });
  }, [authStore]);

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
