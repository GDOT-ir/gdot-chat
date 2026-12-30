import { devWarn } from "@/lib/ui/logger";
import { type Href, useRouter } from "expo-router";
import React, { useEffect, useRef, useLayoutEffect } from "react";

import { isQuietDbCancel } from "@/lib/db/db-errors";
import { checkLocalIdentityHealth, needsSetUpAgain } from "@/lib/identity/local-identity-health";
import { useAppLock } from "@/lib/providers/app-lock-provider";
import { runAfterInteractions, type DeferredHandle } from "@/lib/session/after-interactions";
import { useAppServices } from "@/lib/services/app-services-context";

/** GC-17: shown when this phone's identity key is missing or unreadable. */
export const SET_UP_AGAIN_ROUTE = "/setup-again";

/**
 * Starts sync only while unlocked + DB ready. Stop-before-close on lock is owned by
 * AppLockProvider (runLockShutdown); this cleanup stop is idempotent.
 *
 * GC-17: every unlock first checks that a registered phone still has a readable identity key. If
 * not, sync (and its pre-key replenish) never starts and the user is sent to the "set this phone up
 * again" screen instead.
 */
export function SyncProvider({ children }: { children: React.ReactNode }) {
  const services = useAppServices();
  const { syncService, identityStore, cryptoKeyStore } = services;
  // Step 8: linked-device state (pending countdown, veto banner, activation). Optional in tests.
  const deviceLinkService = (services as { deviceLinkService?: { refresh(): Promise<void>; reset(): void } }).deviceLinkService;
  const { dbReady, isUnlocked } = useAppLock();
  const router = useRouter();
  const routerRef = useRef(router);
  useLayoutEffect(() => {
    routerRef.current = router;
  }, [router]);
  const startedRef = useRef(false);

  useEffect(() => {
    if (!dbReady || !isUnlocked) {
      startedRef.current = false;
      return;
    }
    let alive = true;
    let started = false;
    let linkRefresh: DeferredHandle | null = null;
    void (async () => {
      try {
        const health = await checkLocalIdentityHealth({ identityStore, cryptoKeyStore });
        if (!alive) return;
        if (needsSetUpAgain(health)) {
          devWarn(`[SyncProvider] identity self-check failed (${health}); sync not started`);
          routerRef.current.replace(SET_UP_AGAIN_ROUTE as Href);
          return;
        }
      } catch (e) {
        // Locked/closing while checking: this unlock is over, the next one checks again.
        if (!alive || isQuietDbCancel(e)) return;
        // Anything else says nothing about the key: keep the previous behaviour and start.
      }
      if (!alive) return;
      started = true;
      startedRef.current = true;
      void syncService.start();
      // Not needed for the first frame: refresh linked-device state once the UI has settled.
      if (deviceLinkService) {
        linkRefresh = runAfterInteractions(() => {
          if (!alive) return;
          void deviceLinkService.refresh().catch(() => undefined);
        });
      }
    })();
    return () => {
      alive = false;
      startedRef.current = false;
      linkRefresh?.cancel();
      if (!started) return;
      deviceLinkService?.reset();
      void syncService.stop();
    };
  }, [dbReady, isUnlocked, syncService, deviceLinkService, identityStore, cryptoKeyStore]);

  return <>{children}</>;
}
