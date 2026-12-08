import React, { useEffect, useRef } from "react";

import { useAppLock } from "@/lib/providers/app-lock-provider";
import { useAppServices } from "@/lib/services/app-services-context";

/**
 * Starts sync only while unlocked + DB ready. Stop-before-close on lock is owned by
 * AppLockProvider (runLockShutdown); this cleanup stop is idempotent.
 */
export function SyncProvider({ children }: { children: React.ReactNode }) {
  const services = useAppServices();
  const { syncService } = services;
  // Step 8: linked-device state (pending countdown, veto banner, activation). Optional in tests.
  const deviceLinkService = (services as { deviceLinkService?: { refresh(): Promise<void>; reset(): void } }).deviceLinkService;
  const { dbReady, isUnlocked } = useAppLock();
  const startedRef = useRef(false);

  useEffect(() => {
    if (!dbReady || !isUnlocked) {
      startedRef.current = false;
      return;
    }
    startedRef.current = true;
    void syncService.start();
    void deviceLinkService?.refresh().catch(() => undefined);
    return () => {
      startedRef.current = false;
      deviceLinkService?.reset();
      void syncService.stop();
    };
  }, [dbReady, isUnlocked, syncService, deviceLinkService]);

  return <>{children}</>;
}
