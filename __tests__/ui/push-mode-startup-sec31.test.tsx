/**
 * SEC-31 (UI suite): on app startup the real service wiring loads this profile's saved push mode,
 * runs the one-time legacy gdot_push_mode_v1 migration, and applies the mode to the transport.
 */
import AsyncStorage from "@react-native-async-storage/async-storage";

import type { PushFallbackController } from "@/lib/push/push-transport";
import { DEFAULT_PROFILE_ID, newProfileId, type ServerProfile } from "@/lib/servers/profile-types";

function makeProfile(id: string): ServerProfile {
  const host = id === DEFAULT_PROFILE_ID ? "a.example.org" : "b.example.org";
  return {
    id,
    displayName: id === DEFAULT_PROFILE_ID ? "Default" : "Other",
    baseUrl: `https://${host}`,
    serverId: null,
    pins: [],
    backupPins: [],
    pinMode: "anchor",
    trustMode: "pinned",
    rotationSeq: 0,
    ktPublicKey: null,
    loginOrigin: `https://${host}`,
    minClientVersion: null,
    createdAt: 1,
    lastUsedAt: 1,
    accountCreated: true,
  };
}

/** Fresh module registry = a fresh app launch for the given active profile. */
async function launchApp(profile: ServerProfile): Promise<PushFallbackController> {
  let ctrl: PushFallbackController | null = null;
  jest.isolateModules(() => {
    const active = require("@/lib/servers/active-profile") as typeof import("@/lib/servers/active-profile");
    active.__setActiveProfileForTests(profile);
    const wiring = require("@/lib/services/wiring/push") as typeof import("@/lib/services/wiring/push");
    ctrl = wiring.wirePushAndUpdates({
      apiClient: {} as never,
      syncService: { pullPending: async () => undefined } as never,
    }).pushController;
  });
  // Let the deferred startup load and reconcile finish.
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
  return ctrl!;
}

describe("SEC-31: push mode loaded on startup (UI suite)", () => {
  beforeEach(async () => {
    await AsyncStorage.clear();
  });

  it("loads and applies the active profile's saved 'direct' mode", async () => {
    await AsyncStorage.setItem("gdot.push.mode.v1", "direct");
    const ctrl = await launchApp(makeProfile(DEFAULT_PROFILE_ID));
    expect(ctrl.getState().mode).toBe("direct");
    expect(ctrl.getState().activeTransport).toBe("direct_ws");
    expect(ctrl.getState().fallbackReason).toBe("manual_direct_mode");
  });

  it("loads and applies the active profile's saved 'off' mode", async () => {
    await AsyncStorage.setItem("gdot.push.mode.v1", "off");
    const ctrl = await launchApp(makeProfile(DEFAULT_PROFILE_ID));
    expect(ctrl.getState().mode).toBe("off");
    expect(ctrl.getState().activeTransport).toBe("off");
  });

  it("uses only the active non-default profile's key", async () => {
    const other = newProfileId();
    await AsyncStorage.setItem("gdot.push.mode.v1", "off");
    await AsyncStorage.setItem(`gdot.push.mode.p.${other}.v1`, "direct");
    const ctrl = await launchApp(makeProfile(other));
    expect(ctrl.getState().mode).toBe("direct");
    expect(await AsyncStorage.getItem("gdot.push.mode.v1")).toBe("off");
  });

  it("migrates the legacy global value on startup and applies it", async () => {
    await AsyncStorage.setItem("gdot_push_mode_v1", "direct");
    const ctrl = await launchApp(makeProfile(DEFAULT_PROFILE_ID));
    expect(ctrl.getState().mode).toBe("direct");
    expect(ctrl.getState().fallbackReason).toBe("manual_direct_mode");
    expect(await AsyncStorage.getItem("gdot.push.mode.v1")).toBe("direct");
    expect(await AsyncStorage.getItem("gdot_push_mode_v1")).toBeNull();
  });

  it("keeps the default 'auto' when nothing is saved", async () => {
    const ctrl = await launchApp(makeProfile(DEFAULT_PROFILE_ID));
    expect(ctrl.getState().mode).toBe("auto");
  });
});
