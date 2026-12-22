import { describe, expect, it, vi } from "vitest";

import type { GdotBackgroundSyncNative } from "../../modules/gdot-background-sync/src/types";
import {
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
