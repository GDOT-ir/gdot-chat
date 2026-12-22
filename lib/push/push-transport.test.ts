import { describe, expect, it, vi } from "vitest";

import type { GdotBackgroundSyncNative } from "../../modules/gdot-background-sync/src/types";
import {
  createExpoApnsAdapter,
  PushFallbackController,
  type OptionalFcmAdapter,
  type PushApiClient,
} from "@/lib/push/push-transport";

function makeNativeBg(): GdotBackgroundSyncNative {
  let running = false;
  return {
    isSupported: () => true,
    startService: vi.fn(async () => {
      running = true;
      return true;
    }),
    stopService: vi.fn(async () => {
      running = false;
      return true;
    }),
    getStatus: () => ({ running, connected: running, reconnectAttempts: 0 }),
    isIgnoringBatteryOptimizations: () => false,
    requestIgnoreBatteryOptimizations: vi.fn(async () => true),
    cancelAllNotifications: vi.fn(async () => true),
  };
}

function makeMemoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: async (k: string) => map.get(k) ?? null,
    setItem: async (k: string, v: string) => {
      map.set(k, v);
    },
  };
}

describe("PushFallbackController", () => {
  it("immediately activates direct_ws in auto mode when FCM is unconfigured", async () => {
    const native = makeNativeBg();
    const api: PushApiClient = {
      setPushToken: vi.fn(async () => undefined),
      probePush: vi.fn(async () => ({ fcmConfigured: false, fcmReachable: false, reason: "fcm_not_configured", probeId: null })),
    };

    const ctrl = new PushFallbackController({
      api,
      getHubUrl: () => "https://chat.example.org/hubs/messages",
      getAccessToken: async () => "jwt-token",
      clientVersion: "0.3.0",
      nativeModule: native,
      storage: makeMemoryStorage(),
    });

    const state = await ctrl.reconcile();
    expect(state.mode).toBe("auto");
    expect(state.activeTransport).toBe("direct_ws");
    expect(state.fallbackReason).toBe("fcm_not_configured");
    expect(native.startService).toHaveBeenCalledTimes(1);
    expect(api.probePush).not.toHaveBeenCalled();
  });

  it("falls back to direct_ws and syncs inbox when server->Google FCM fails", async () => {
    const native = makeNativeBg();
    const onSwitchoverSync = vi.fn(async () => undefined);
    const fcmAdapter: OptionalFcmAdapter = { isConfigured: true, getToken: async () => "fcm-tok-1" };
    const api: PushApiClient = {
      setPushToken: vi.fn(async () => undefined),
      probePush: vi.fn(async () => ({
        fcmConfigured: true,
        fcmReachable: false,
        reason: "server_fcm_unreachable",
        probeId: null,
      })),
    };

    const ctrl = new PushFallbackController({
      api,
      getHubUrl: () => "https://chat.example.org/hubs/messages",
      getAccessToken: async () => "jwt-token",
      clientVersion: "0.3.0",
      onSwitchoverSync,
      nativeModule: native,
      fcmAdapter,
      probeTimeoutMs: 50,
      storage: makeMemoryStorage(),
    });

    const state = await ctrl.reconcile();
    expect(state.activeTransport).toBe("direct_ws");
    expect(state.fallbackReason).toBe("server_fcm_unreachable");
    expect(onSwitchoverSync).toHaveBeenCalledTimes(1);
  });

  it("falls back to direct_ws when phone->Google probe times out, and switches back when FCM recovers", async () => {
    const native = makeNativeBg();
    const onSwitchoverSync = vi.fn(async () => undefined);
    const fcmAdapter: OptionalFcmAdapter = { isConfigured: true, getToken: async () => "fcm-tok-2" };
    const api: PushApiClient = {
      setPushToken: vi.fn(async () => undefined),
      probePush: vi.fn(async () => ({
        fcmConfigured: true,
        fcmReachable: true,
        reason: null,
        probeId: "probe-xyz",
      })),
    };

    const ctrl = new PushFallbackController({
      api,
      getHubUrl: () => "https://chat.example.org/hubs/messages",
      getAccessToken: async () => "jwt-token",
      clientVersion: "0.3.0",
      onSwitchoverSync,
      nativeModule: native,
      fcmAdapter,
      probeTimeoutMs: 30,
      storage: makeMemoryStorage(),
    });

    // First reconcile: client never receives probe -> timeout fallback.
    const fallenBack = await ctrl.reconcile();
    expect(fallenBack.activeTransport).toBe("direct_ws");
    expect(fallenBack.fallbackReason).toBe("client_fcm_timeout");
    expect(onSwitchoverSync).toHaveBeenCalledTimes(1);

    // Second reconcile: client receives probe -> recovers to FCM and stops foreground service.
    const p = ctrl.reconcile();
    setTimeout(() => ctrl.notifyProbeReceived("probe-xyz"), 5);
    const recovered = await p;
    expect(recovered.activeTransport).toBe("fcm");
    expect(recovered.fallbackReason).toBeNull();
    expect(native.stopService).toHaveBeenCalled();
  });

  it("clears server push token in direct/off modes and on stopAndClear()", async () => {
    const native = makeNativeBg();
    const api: PushApiClient = {
      setPushToken: vi.fn(async () => undefined),
      probePush: vi.fn(async () => ({ fcmConfigured: false, fcmReachable: false, reason: "fcm_not_configured", probeId: null })),
    };

    const ctrl = new PushFallbackController({
      api,
      getHubUrl: () => "https://chat.example.org/hubs/messages",
      getAccessToken: async () => "jwt-token",
      clientVersion: "0.3.0",
      nativeModule: native,
      storage: makeMemoryStorage(),
    });

    const direct = await ctrl.setMode("direct");
    expect(direct.activeTransport).toBe("direct_ws");
    expect(api.setPushToken).toHaveBeenCalledWith(null);

    const off = await ctrl.setMode("off");
    expect(off.activeTransport).toBe("off");
    expect(native.stopService).toHaveBeenCalled();

    await ctrl.stopAndClear();
    expect(native.cancelAllNotifications).toHaveBeenCalled();
  });

  it("uses notify-only token for direct_ws while full access token is locked (null)", async () => {
    const native = makeNativeBg();
    const api: PushApiClient = {
      setPushToken: vi.fn(async () => undefined),
      probePush: vi.fn(async () => ({ fcmConfigured: false, fcmReachable: false, reason: "fcm_not_configured", probeId: null })),
    };

    const ctrl = new PushFallbackController({
      api,
      getHubUrl: () => "https://chat.example.org/hubs/notify",
      getAccessToken: async () => null,
      getNotifyToken: async () => "notify-only-jwt",
      clientVersion: "0.4.0",
      nativeModule: native,
      storage: makeMemoryStorage(),
    });

    const state = await ctrl.reconcile();
    expect(state.activeTransport).toBe("direct_ws");
    expect(native.startService).toHaveBeenCalledWith(
      "https://chat.example.org/hubs/notify",
      "notify-only-jwt",
      "0.4.0",
    );
  });
});

describe("createExpoApnsAdapter (D-01 iOS APNs)", () => {
  it("disables cleanly on non-iOS platforms, simulators, and missing modules", async () => {
    const androidAdapter = createExpoApnsAdapter({
      platformOS: "android",
      isDevice: true,
      notificationsModule: { getDevicePushTokenAsync: async () => ({ type: "ios", data: "tok" }) },
    });
    expect(androidAdapter.isConfigured).toBe(false);
    expect(await androidAdapter.getToken()).toBeNull();

    const simAdapter = createExpoApnsAdapter({
      platformOS: "ios",
      isDevice: false,
      notificationsModule: { getDevicePushTokenAsync: async () => ({ type: "ios", data: "tok" }) },
    });
    expect(simAdapter.isConfigured).toBe(false);
    expect(await simAdapter.getToken()).toBeNull();

    const missingAdapter = createExpoApnsAdapter({
      platformOS: "ios",
      isDevice: true,
      notificationsModule: null,
    });
    expect(missingAdapter.isConfigured).toBe(false);
    expect(await missingAdapter.getToken()).toBeNull();
  });

  it("requests notification permission when needed and returns null if denied", async () => {
    const requestPermissionsAsync = vi.fn(async () => ({ granted: false, status: "denied" }));
    const getDevicePushTokenAsync = vi.fn(async () => ({ type: "ios", data: "deadbeef" }));

    const adapter = createExpoApnsAdapter({
      platformOS: "ios",
      isDevice: true,
      notificationsModule: {
        getPermissionsAsync: async () => ({ granted: false, status: "undetermined" }),
        requestPermissionsAsync,
        getDevicePushTokenAsync,
      },
    });
    expect(adapter.isConfigured).toBe(true);
    expect(adapter.platform).toBe("apns");
    expect(await adapter.getToken()).toBeNull();
    expect(requestPermissionsAsync).toHaveBeenCalledTimes(1);
    expect(getDevicePushTokenAsync).not.toHaveBeenCalled();
  });

  it("returns the APNs device token and forwards platform='apns' to setPushToken", async () => {
    const adapter = createExpoApnsAdapter({
      platformOS: "ios",
      isDevice: true,
      notificationsModule: {
        getPermissionsAsync: async () => ({ granted: true, status: "granted" }),
        getDevicePushTokenAsync: async () => ({ type: "ios", data: " apns-hex-token-123 " }),
      },
    });
    expect(await adapter.getToken()).toBe("apns-hex-token-123");

    const native = makeNativeBg();
    const api: PushApiClient = {
      setPushToken: vi.fn(async () => undefined),
      probePush: vi.fn(async () => ({ fcmConfigured: false, fcmReachable: false, reason: "fcm_not_configured", probeId: null })),
    };

    const ctrl = new PushFallbackController({
      api,
      getHubUrl: () => "https://chat.example.org/hubs/notify",
      getAccessToken: async () => "jwt",
      clientVersion: "0.4.0",
      nativeModule: native,
      fcmAdapter: adapter,
      storage: makeMemoryStorage(),
    });
    await ctrl.reconcile();
    expect(api.setPushToken).toHaveBeenCalledWith("apns-hex-token-123", "apns");
  });

  it("ignores non-ios token payloads and catches token errors gracefully", async () => {
    const wrongType = createExpoApnsAdapter({
      platformOS: "ios",
      isDevice: true,
      notificationsModule: {
        getPermissionsAsync: async () => ({ granted: true }),
        getDevicePushTokenAsync: async () => ({ type: "android", data: "fcm-token" }),
      },
    });
    expect(await wrongType.getToken()).toBeNull();

    const throwsAdapter = createExpoApnsAdapter({
      platformOS: "ios",
      isDevice: true,
      notificationsModule: {
        getPermissionsAsync: async () => {
          throw new Error("boom");
        },
        getDevicePushTokenAsync: async () => ({ type: "ios", data: "tok" }),
      },
    });
    expect(await throwsAdapter.getToken()).toBeNull();
  });
});
