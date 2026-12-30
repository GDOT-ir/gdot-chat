import { devWarn } from "@/lib/ui/logger";
import { type Href, usePathname, useRouter } from "expo-router";
import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef, useLayoutEffect,
  useState,
} from "react";
import { AppState, type AppStateStatus, Keyboard, Platform, View } from "react-native";

import { PrivacyCover } from "@/components/privacy-cover";
import { appLockoutClock } from "@/lib/crypto/monotonic-clock";
import { runDbMaintenance } from "@/lib/db/db-maintenance";
import { screenCapture } from "@/lib/identity/app-hardware-keys";
import { AutoLockController } from "@/lib/session/auto-lock";
import { clearExternalActivityHost, setExternalActivityHost } from "@/lib/session/external-activity-lock-exemption";
import { defaultLockPrefs, loadLockPrefs, saveLockPrefs, type LockPrefs } from "@/lib/session/lock-prefs";
import { userActivity } from "@/lib/session/user-activity";

import {
  AppAuthError,
  type AppAuthErrorCode,
  isUserCancelAuth,
} from "@/lib/auth/app-auth-error";
import { mapSecureStoreAuthError } from "@/lib/auth/biometric-capability";
import { isPublicRoute } from "@/lib/auth/public-routes";
import { ensureSignalInitialized } from "@/lib/crypto/init-signal";
import type { PinInput } from "@/lib/crypto/pin-kek";
import { useAppServices } from "@/lib/services/app-services-context";
import { rememberRemovalIdentity } from "@/lib/session/attempt-wipe";
import { runLockShutdown } from "@/lib/session/lock-shutdown";
import { usePirStatusStore } from "@/stores/pir-status-store";

export type UnlockResult =
  | { ok: true }
  | { ok: false; code: AppAuthErrorCode };

type AppLockContextValue = {
  isUnlocked: boolean;
  dbReady: boolean;
  lockEpoch: number;
  unlock: (pin?: PinInput) => Promise<UnlockResult>;
  lock: () => void;
  /** Suppress immediate background lock (OS dialogs, biometric UI). */
  beginSuppressBackgroundLock: () => void;
  endSuppressBackgroundLock: () => void;
  /** Round 5: auto-lock / privacy settings (Settings reads and changes them). */
  lockPrefs: LockPrefs;
  setLockPrefs: (change: Partial<LockPrefs>) => Promise<void>;
};

const AppLockContext = createContext<AppLockContextValue | null>(null);

const LOCK_ROUTE = "/lock";
export function AppLockProvider({ children }: { children: React.ReactNode }) {
  const { appLockStore, authStore, kekManager, db, syncService, mediaVault, mediaTransfer, ownIdentityStore, disappearing, messageNotificationCoordinator, profilePhotoService, pirStatusService } = useAppServices();
  const router = useRouter();
  const pathname = usePathname();
  const [isUnlocked, setIsUnlocked] = useState(false);
  const [dbReady, setDbReady] = useState(false);
  const [lockEpoch, setLockEpoch] = useState(0);
  const unlockInProgressRef = useRef(false);
  /** Bumped by every lock: an unlock that started before it is discarded (SEC-15). */
  const lockGenerationRef = useRef(0);
  const [lockPrefs, setLockPrefsState] = useState<LockPrefs>(() => defaultLockPrefs(Platform.OS));
  const lockPrefsRef = useRef(lockPrefs);
  const [covered, setCovered] = useState(false);
  const [controller] = useState(
    () =>
      new AutoLockController({
        clock: appLockoutClock,
        lock: () => appLockStore.lock(),
        isUnlocked: () => appLockStore.isUnlocked,
        isSuppressed: () => appLockStore.isSuppressingBackgroundLock(),
      }),
  );

  // The app's own system prompts (permission dialogs, pickers) may use the bounded exemption.
  useEffect(() => {
    setExternalActivityHost(controller);
    return () => clearExternalActivityHost(controller);
  }, [controller]);
  const pathnameRef = useRef(pathname);
  const routerRef = useRef(router);
  const mediaTransferRef = useRef(mediaTransfer);
  useLayoutEffect(() => {
    pathnameRef.current = pathname;
    routerRef.current = router;
    mediaTransferRef.current = mediaTransfer;
  }, [pathname, router, mediaTransfer]);

  useEffect(() => {
    void ensureSignalInitialized();
  }, []);

  const applyPrefs = useCallback(
    (p: LockPrefs) => {
      lockPrefsRef.current = p;
      setLockPrefsState(p);
      controller.setPrefs({ timeoutMs: p.timeoutMs, idleMs: p.idleMs });
      void screenCapture.set({ setting: (Platform.OS === "android" || Platform.OS === "ios") && p.screenSecurity });
    },
    [controller],
  );

  useEffect(() => {
    let alive = true;
    void loadLockPrefs(defaultLockPrefs(Platform.OS)).then((p) => {
      if (alive) applyPrefs(p);
    });
    return () => {
      alive = false;
    };
  }, [applyPrefs]);

  const setLockPrefs = useCallback(
    async (change: Partial<LockPrefs>) => {
      const next = { ...lockPrefsRef.current, ...change };
      applyPrefs(next); // synchronously, so quick successive changes build on each other
      await saveLockPrefs(next);
    },
    [applyPrefs],
  );

  // Typing on the soft keyboard is not a touch on the app: showing it, and every (throttled)
  // text change in the app's inputs, count as activity.
  useEffect(() => {
    const sub = Keyboard.addListener("keyboardDidShow", () => controller.onTouch());
    // Typing in the app's text inputs (throttled in lib/session/user-activity.ts).
    const off = userActivity.subscribe(() => controller.onTouch());
    return () => {
      sub.remove();
      off();
    };
  }, [controller]);

  /** GC-16: the DB open in progress; overlapping unlocks share it instead of opening twice. */
  const openInFlightRef = useRef<Promise<void> | null>(null);
  const openDatabase = useCallback(
    async (pin?: PinInput) => {
      if (!db.isOpen()) {
        if (!openInFlightRef.current) {
          const pending = (async () => {
            if (typeof kekManager.getDbUnlockCredential === "function") {
              const cred = await kekManager.getDbUnlockCredential({ pin });
              if (cred.kind === "vault") {
                if (typeof db.openWithNativeVault !== "function" || typeof authStore.unlockWithNativeVault !== "function") {
                  throw new Error("Native key-vault bridge is unavailable in this build");
                }
                await db.openWithNativeVault(cred.handle);
                await authStore.unlockWithNativeVault(cred.handle);
              } else {
                try {
                  await db.open(cred.bytes);
                  await authStore.unlock(cred.bytes);
                } finally {
                  cred.bytes.fill(0);
                }
              }
            } else if (typeof kekManager.getKeyBytesForDb === "function") {
              const keyBytes = await kekManager.getKeyBytesForDb({ pin });
              try {
                await db.open(keyBytes);
                await authStore.unlock(keyBytes);
              } finally {
                keyBytes.fill(0);
              }
            } else {
              const passphrase = await kekManager.getPassphraseForDb({ pin });
              await db.open(passphrase);
              await authStore.unlock(passphrase);
            }
          })().finally(() => {
            if (openInFlightRef.current === pending) openInFlightRef.current = null;
          });
          openInFlightRef.current = pending;
        }
        await openInFlightRef.current;
      }
      // Round 3: what a wrong-PIN wipe needs to sign this device's removal while the DB is locked.
      void ownIdentityStore
        ?.get()
        .then((own) => rememberRemovalIdentity(own))
        .catch(() => undefined);
      setDbReady(true);
    },
    [authStore, db, kekManager, ownIdentityStore],
  );

  const lock = useCallback(() => {
    appLockStore.lock();
  }, [appLockStore]);

  const beginSuppressBackgroundLock = useCallback(() => {
    appLockStore.beginSuppressBackgroundLock();
  }, [appLockStore]);

  const endSuppressBackgroundLock = useCallback(() => {
    appLockStore.endSuppressBackgroundLock();
  }, [appLockStore]);

  const unlock = useCallback(
    async (pin?: PinInput): Promise<UnlockResult> => {
      unlockInProgressRef.current = true;
      const generation = lockGenerationRef.current;
      // Only the fingerprint prompt (an OS sheet that may background the app) is suppressed; a
      // PIN unlock has no sheet, so leaving the app during it is remembered and judged after.
      const suppress = pin === undefined;
      if (suppress) appLockStore.beginSuppressBackgroundLock();
      else controller.beginUnlock();
      try {
        // Biometric: SecureStore requireAuthentication only (one prompt).
        // PIN mode: unwrap KEK with app PIN (no SecureStore biometric gate).
        // If DB is already open (e.g. right after login/register), skip unwrap.
        await openDatabase(pin);
        if (generation !== lockGenerationRef.current) {
          // Locked while this unlock was running: the result is thrown away.
          authStore.lock();
          kekManager.clearCachedPassphrase();
          await db.close().catch(() => undefined);
          setDbReady(false);
          return { ok: false, code: "USER_CANCEL" };
        }
        appLockStore.unlock();
        setIsUnlocked(true);
        void profilePhotoService?.flushPending?.().catch(() => undefined);
        void pirStatusService?.flushPending?.().catch(() => undefined);
        void disappearing?.sweep?.().catch(() => undefined);
        controller.onUnlocked();
        if (!appLockStore.isUnlocked) return { ok: false, code: "USER_CANCEL" };
        return { ok: true };
      } catch (error) {
        controller.endUnlock();
        if (isUserCancelAuth(error)) {
          return { ok: false, code: "USER_CANCEL" };
        }
        const mapped =
          error instanceof AppAuthError
            ? error
            : mapSecureStoreAuthError(error);
        return { ok: false, code: mapped.code };
      } finally {
        if (pin instanceof Uint8Array) pin.fill(0);
        unlockInProgressRef.current = false;
        if (suppress) appLockStore.endSuppressBackgroundLock();
      }
    },
    [openDatabase, appLockStore, authStore, controller, kekManager, db, profilePhotoService, pirStatusService, disappearing],
  );

  useEffect(() => {
    return appLockStore.onLock(() => {
      lockGenerationRef.current += 1;
      controller.onLocked();
      // Clear cache first (sync) so /lock warm-path cannot auto-unlock
      // against the async DB close, and immediately zeroize full auth tokens.
      authStore.lock();
      kekManager.clearCachedPassphrase();
      // Clear native streaming media keys and wipe any leftover gdot-media-tmp (Documents stay ciphertext-only).
      void mediaVault.clearOnLock();
      profilePhotoService?.clearOnLock?.();
      // Drop single-flight markers so a transfer interrupted by the lock never blocks a later one.
      mediaTransferRef.current?.clearTransferFlights?.();
      setIsUnlocked(false);
      setDbReady(false);
      setLockEpoch((n) => n + 1);
      // Navigate synchronously — deferred replace while backgrounded is dropped.
      const path = pathnameRef.current;
      if (!isPublicRoute(path)) {
        routerRef.current.replace(LOCK_ROUTE as Href);
      }
      // P2-02: bounded disappearing sweep before stopping sync and closing DB.
      void runLockShutdown({
        preClose: () => disappearing?.sweepBeforeLock?.() ?? Promise.resolve(),
        stopSync: () => syncService.stop(),
        closeDb: () => db.close(),
      });
    });
  }, [appLockStore, authStore, kekManager, db, syncService, mediaVault, controller, disappearing, profilePhotoService]);

  // GC-16: a dead native DB handle cannot recover in place — lock, so the next unlock reopens it.
  useEffect(() => {
    return db.onDeadHandle?.(() => {
      if (__DEV__) devWarn("[AppLock] native DB handle died; locking to reopen it");
      if (appLockStore.isUnlocked) appLockStore.lock();
      else setDbReady(false);
    });
  }, [db, appLockStore]);

  // Stable subscription — pathname/router read via refs so we never flip the listener.
  useEffect(() => {
    // PERF-16: previous AppState, so maintenance runs only when leaving the foreground (inactive -> background is not a new leave).
    let previous: string | null | undefined = AppState.currentState;
    const onChange = (state: AppStateStatus) => {
      const leftForeground =
        previous !== "background" &&
        previous !== "inactive" &&
        (state === "background" || state === "inactive");
      previous = state;
      const prefs = lockPrefsRef.current;
      // Privacy cover: in-app view (iOS app switcher) and, on Android, the FLAG_SECURE hiding.
      const away = state !== "active";
      messageNotificationCoordinator?.setAppInForeground(state === "active");
      // P2-02: best-effort disappearing sweep as the app moves to inactive/background.
      if ((state === "background" || state === "inactive") && appLockStore.isUnlocked) {
        void disappearing?.sweep?.().catch(() => undefined);
      }
      // PERF-16: throttled FTS5 optimize (24 h) + WAL TRUNCATE checkpoint (15 min) while the DB
      // is open and unlocked. Fire-and-forget and never throws, so it neither delays nor
      // interferes with auto-lock: if the lock closes the DB first, maintenance no-ops quietly
      // (closed-handle errors are swallowed inside runDbMaintenance / the gate).
      if (leftForeground && appLockStore.isUnlocked && db.isOpen()) {
        void runDbMaintenance(db).catch(() => undefined);
      }
      setCovered(prefs.hideInSwitcher && away);
      void screenCapture.set({ switcherCover: (Platform.OS === "android" || Platform.OS === "ios") && prefs.hideInSwitcher && away });
      controller.onAppState(state);
      const suppressing = appLockStore.isSuppressingBackgroundLock();
      // Resume while locked: ensure /lock even if a background replace was dropped.
      if (
        state === "active" &&
        !unlockInProgressRef.current &&
        !suppressing &&
        !appLockStore.isUnlocked &&
        !isPublicRoute(pathnameRef.current)
      ) {
        routerRef.current.replace(LOCK_ROUTE as Href);
      }
    };
    const sub = AppState.addEventListener("change", onChange);
    return () => sub.remove();
  }, [appLockStore, controller, disappearing, db, messageNotificationCoordinator]);

  useEffect(() => {
    if (!dbReady && !isPublicRoute(pathname)) {
      router.replace(LOCK_ROUTE as Href);
    }
  }, [dbReady, pathname, router]);

  useEffect(() => {
    if (isUnlocked) {
      if (pirStatusService) pirStatusService.handleUnlock();
      else usePirStatusStore.getState().handleUnlock();
    } else {
      if (pirStatusService) pirStatusService.handleLock();
      else usePirStatusStore.getState().handleLock();
    }
  }, [isUnlocked, pirStatusService]);

  useEffect(() => {
    const sub = AppState.addEventListener("change", (next: AppStateStatus) => {
      if (pirStatusService) pirStatusService.handleAppState(next);
      else usePirStatusStore.getState().handleAppState(next);
    });
    return () => sub.remove();
  }, [pirStatusService]);

  return (
    <AppLockContext.Provider
      value={{
        isUnlocked,
        dbReady,
        lockEpoch,
        unlock,
        lock,
        beginSuppressBackgroundLock,
        endSuppressBackgroundLock,
        lockPrefs,
        setLockPrefs,
      }}
    >
      <View style={{ flex: 1 }} onStartShouldSetResponderCapture={() => (controller.onTouch(), false)}>
        {children}
        {covered ? <PrivacyCover /> : null}
      </View>
    </AppLockContext.Provider>
  );
}

export function useAppLock(): AppLockContextValue {
  const ctx = useContext(AppLockContext);
  if (!ctx) throw new Error("useAppLock requires AppLockProvider");
  return ctx;
}
