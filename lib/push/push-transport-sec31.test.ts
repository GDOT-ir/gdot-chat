/**
 * SEC-31 (Option 1): per-profile namespacing of push mode AsyncStorage key,
 * one-time idempotent migration from global gdot_push_mode_v1, and cleanup on
 * stopAndClear (sign-out) and wipeProfileStorage.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  LEGACY_PUSH_MODE_STORAGE_KEY,
  PUSH_MODE_STORAGE_PREFIX,
  PushFallbackController,
  pushModeStorageKey,
  type PushApiClient,
} from "@/lib/push/push-transport";
import { __setActiveProfileForTests } from "@/lib/servers/active-profile";
import { ACCOUNT_ASYNC_PREFIXES, namesFor } from "@/lib/servers/profile-namespace";
import { DEFAULT_PROFILE_ID, newProfileId, type ServerProfile } from "@/lib/servers/profile-types";
import { wipeProfileStorage } from "@/lib/servers/profile-wipe";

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

function makeStorage(seed: Record<string, string> = {}) {
  const data = new Map<string, string>(Object.entries(seed));
  return {
    data,
    getItem: vi.fn(async (k: string) => data.get(k) ?? null),
    setItem: vi.fn(async (k: string, v: string) => { data.set(k, v); }),
    removeItem: vi.fn(async (k: string) => { data.delete(k); }),
  };
}

function makeController(storage: ReturnType<typeof makeStorage>) {
  const api: PushApiClient = {
    setPushToken: vi.fn(async () => undefined),
    probePush: vi.fn(async () => ({ fcmConfigured: false, fcmReachable: false, reason: "fcm_not_configured", probeId: null })),
  };
  return new PushFallbackController({
    api,
    getHubUrl: () => "https://chat.example.org/hubs/notify",
    getAccessToken: async () => "jwt",
    clientVersion: "0.4.0",
    nativeModule: null,
    storage,
  });
}

describe("SEC-31: per-profile push mode AsyncStorage key", () => {
  afterEach(() => {
    __setActiveProfileForTests(null);
  });

  it("registers gdot.push.mode. in ACCOUNT_ASYNC_PREFIXES and namespaces non-default profiles", () => {
    expect(ACCOUNT_ASYNC_PREFIXES).toContain(PUSH_MODE_STORAGE_PREFIX);
    const otherId = newProfileId();
    expect(pushModeStorageKey(namesFor(DEFAULT_PROFILE_ID).asyncPrefix(PUSH_MODE_STORAGE_PREFIX))).toBe("gdot.push.mode.v1");
    expect(pushModeStorageKey(namesFor(otherId).asyncPrefix(PUSH_MODE_STORAGE_PREFIX))).toBe(`gdot.push.mode.p.${otherId}.v1`);
  });

  it("isolates push mode between two server profiles with zero bleed", async () => {
    const profileA = makeProfile(DEFAULT_PROFILE_ID);
    const profileB = makeProfile(newProfileId());
    const storage = makeStorage();

    __setActiveProfileForTests(profileA);
    const ctrlA = makeController(storage);
    await ctrlA.setMode("direct");

    __setActiveProfileForTests(profileB);
    const ctrlB = makeController(storage);
    expect(await ctrlB.loadSavedMode()).toBe("auto");
    await ctrlB.setMode("off");

    __setActiveProfileForTests(profileA);
    const ctrlAReload = makeController(storage);
    expect(await ctrlAReload.loadSavedMode()).toBe("direct");
    expect(storage.data.get(`gdot.push.mode.v1`)).toBe("direct");
    expect(storage.data.get(`gdot.push.mode.p.${profileB.id}.v1`)).toBe("off");
  });

  it("migrates legacy gdot_push_mode_v1 once, deletes it, and does not bleed to other profiles", async () => {
    const profileA = makeProfile(DEFAULT_PROFILE_ID);
    const profileB = makeProfile(newProfileId());
    const storage = makeStorage({ [LEGACY_PUSH_MODE_STORAGE_KEY]: "direct" });

    __setActiveProfileForTests(profileA);
    const ctrlA = makeController(storage);
    expect(await ctrlA.loadSavedMode()).toBe("direct");
    expect(storage.data.get("gdot.push.mode.v1")).toBe("direct");
    expect(storage.data.has(LEGACY_PUSH_MODE_STORAGE_KEY)).toBe(false);

    // Re-running loadSavedMode is idempotent (no redundant legacy read/write).
    const writesBefore = storage.setItem.mock.calls.length;
    expect(await ctrlA.loadSavedMode()).toBe("direct");
    expect(storage.setItem.mock.calls.length).toBe(writesBefore);

    // Switching to profile B does not inherit the migrated value.
    __setActiveProfileForTests(profileB);
    const ctrlB = makeController(storage);
    expect(await ctrlB.loadSavedMode()).toBe("auto");
  });

  it("preserves existing namespaced value and drops corrupt legacy values", async () => {
    const profileA = makeProfile(DEFAULT_PROFILE_ID);
    __setActiveProfileForTests(profileA);

    const storageExisting = makeStorage({
      [LEGACY_PUSH_MODE_STORAGE_KEY]: "off",
      "gdot.push.mode.v1": "direct",
    });
    expect(await makeController(storageExisting).loadSavedMode()).toBe("direct");
    expect(storageExisting.data.has(LEGACY_PUSH_MODE_STORAGE_KEY)).toBe(false);

    const storageCorrupt = makeStorage({ [LEGACY_PUSH_MODE_STORAGE_KEY]: "bogus" });
    expect(await makeController(storageCorrupt).loadSavedMode()).toBe("auto");
    expect(storageCorrupt.data.has("gdot.push.mode.v1")).toBe(false);
    expect(storageCorrupt.data.has(LEGACY_PUSH_MODE_STORAGE_KEY)).toBe(false);
  });

  it("stopAndClear removes only the active profile push mode key", async () => {
    const profileB = makeProfile(newProfileId());
    const storage = makeStorage({
      "gdot.push.mode.v1": "direct",
      [`gdot.push.mode.p.${profileB.id}.v1`]: "off",
    });

    __setActiveProfileForTests(profileB);
    await makeController(storage).stopAndClear();
    expect(storage.data.has(`gdot.push.mode.p.${profileB.id}.v1`)).toBe(false);
    expect(storage.data.get("gdot.push.mode.v1")).toBe("direct");
  });

  it("wipeProfileStorage removes only the wiped profile push mode key (and legacy key on default wipe)", async () => {
    const profileB = makeProfile(newProfileId());
    const keys = new Set([
      "gdot.push.mode.v1",
      "gdot_push_mode_v1",
      `gdot.push.mode.p.${profileB.id}.v1`,
    ]);
    const deps = {
      deleteDatabaseFile: async () => undefined,
      deleteHardwareKey: async () => undefined,
      deleteDirectory: async () => undefined,
      secureDelete: async () => undefined,
      asyncKeys: async () => [...keys],
      asyncRemove: async (rm: string[]) => { for (const k of rm) keys.delete(k); },
    };

    // Wiping profile B removes only B.
    await wipeProfileStorage(profileB.id, deps);
    expect(keys.has(`gdot.push.mode.p.${profileB.id}.v1`)).toBe(false);
    expect(keys.has("gdot.push.mode.v1")).toBe(true);
    expect(keys.has("gdot_push_mode_v1")).toBe(true);

    // Wiping default removes default namespaced and legacy global keys.
    await wipeProfileStorage(DEFAULT_PROFILE_ID, deps);
    expect(keys.size).toBe(0);
  });
});
