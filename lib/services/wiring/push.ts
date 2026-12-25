import type { ApiClient } from "@/lib/api/api-client";
import { AuthApi } from "@/lib/api/auth-api";
import { PushApi } from "@/lib/api/push-api";
import { withClientVersionQuery } from "@/lib/api/signalr-client";
import {
  API_BASE_URL,
  CLIENT_VERSION,
  CLIENT_VERSION_CODE,
  SIGNALR_NOTIFY_HUB_URL,
  UPDATE_SIGNING_PUBLIC_KEY_BASE64,
} from "@/lib/config";
import { createExpoApnsAdapter, PushFallbackController } from "@/lib/push/push-transport";
import { appLockStore } from "@/lib/session/app-lock-store";
import { authStore } from "@/lib/session/auth-store";
import type { SyncService } from "@/lib/session/sync-service";
import { UpdateService } from "@/lib/updates/update-service";

export function wirePushAndUpdates(deps: {
  apiClient: ApiClient;
  syncService: SyncService;
}) {
  const { apiClient, syncService } = deps;

  const pushApi = new PushApi(apiClient);
  const updateService = new UpdateService({
    apiBaseUrl: API_BASE_URL,
    currentVersionName: CLIENT_VERSION,
    fallbackVersionCode: CLIENT_VERSION_CODE,
    updateSigningPublicKeyBase64: UPDATE_SIGNING_PUBLIC_KEY_BASE64,
  });
  const pushController = new PushFallbackController({
    api: pushApi,
    getHubUrl: () => withClientVersionQuery(SIGNALR_NOTIFY_HUB_URL, CLIENT_VERSION),
    getAccessToken: () => authStore.getAccessToken(),
    getNotifyToken: () => authStore.getNotifyToken(),
    clientVersion: CLIENT_VERSION,
    fcmAdapter: createExpoApnsAdapter(),
    onSwitchoverSync: () => syncService.pullPending(),
  });
  // SEC-31: load this profile's saved push mode (running the one-time legacy gdot_push_mode_v1
  // migration) and apply it to the transport, the same way setMode() does via reconcile().
  // The active profile is resolved synchronously before services are built and the mode lives in
  // AsyncStorage (not the locked database), so this can run at construction. Deferred to a
  // microtask so startup is never blocked, runs once per JS runtime (= once per profile, since a
  // profile switch restarts the runtime), and never throws into startup.
  void Promise.resolve()
    .then(async () => {
      await pushController.loadSavedMode();
      await pushController.reconcile();
    })
    .catch(() => undefined);

  // N4-09 Option 3: always zeroize KEK-unwrapped full session tokens on lock; notify token remains
  // readable in SecureStore for background wake alerts while locked.
  appLockStore.onLock(() => authStore.lock());
  const authApiInstance = new AuthApi(apiClient);
  // After unlock, if an upgraded account has no notify token yet, mint one automatically.
  appLockStore.onUnlock(() => {
    void (async () => {
      if (!authStore.isUnlocked()) return;
      const access = await authStore.getAccessToken();
      if (!access) return;
      const existing = await authStore.getNotifyToken();
      if (existing) return;
      const minted = await authApiInstance.issueNotifyToken();
      await authStore.setNotifyToken(minted.notifyToken, minted.expiresAt);
    })().catch(() => undefined);
  });

  return {
    pushApi,
    updateService,
    pushController,
    authApiInstance,
  };
}
