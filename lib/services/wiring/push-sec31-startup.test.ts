/**
 * SEC-31 wiring: the saved per-profile push mode (and the one-time legacy migration) must be
 * loaded and applied when the real app services are wired (wirePushAndUpdates), not only when a
 * test calls loadSavedMode() directly.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LEGACY_PUSH_MODE_STORAGE_KEY } from "@/lib/push/push-transport";
import type { ApiClient } from "@/lib/api/api-client";
import type { SyncService } from "@/lib/session/sync-service";
import { DEFAULT_PROFILE_ID, newProfileId, type ServerProfile } from "@/lib/servers/profile-types";


const mem = vi.hoisted(() => new Map<string, string>());
/** When set, reading the default profile key returns the value as of the call but resolves only after the gate opens. */
const readGate = vi.hoisted(() => ({
  current: null as Promise<void> | null,
  onRead: null as (() => void) | null,
}));

vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: vi.fn(async (k: string) => {
      const snapshot = mem.get(k) ?? null;
      if (k === "gdot.push.mode.v1") {
        readGate.onRead?.();
        if (readGate.current) await readGate.current;
      }
      return snapshot;
    }),
    setItem: vi.fn(async (k: string, v: string) => {
      mem.set(k, v);
    }),
    removeItem: vi.fn(async (k: string) => {
      mem.delete(k);
    }),
  },
}));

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

/** Fresh module graph = a fresh app launch (profile switch restarts the JS runtime the same way). */
async function launchApp(profile: ServerProfile) {
  vi.resetModules();
  // Set the profile on the fresh module graph that the wiring will read.
  const { __setActiveProfileForTests } = await import("@/lib/servers/active-profile");
  __setActiveProfileForTests(profile);
  const { wirePushAndUpdates } = await import("@/lib/services/wiring/push");
  const apiClient = { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() } as unknown as ApiClient;
  const syncService = { pullPending: vi.fn(async () => undefined) } as unknown as SyncService;
  return wirePushAndUpdates({ apiClient, syncService }).pushController;
}

async function settle() {
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
}

describe("SEC-31: saved push mode is loaded and applied on app startup", () => {
  beforeEach(() => {
    mem.clear();
    readGate.current = null;
    readGate.onRead = null;
  });
  afterEach(() => {
  });

  it("loads the active profile's saved mode and applies it to the transport", async () => {
    mem.set("gdot.push.mode.v1", "off");

    const ctrl = await launchApp(makeProfile(DEFAULT_PROFILE_ID));
    expect(ctrl.getState().mode).toBe("auto"); // not loaded synchronously: startup is not blocked
    await settle();

    expect(ctrl.getState().mode).toBe("off");
    expect(ctrl.getState().activeTransport).toBe("off");
  });

  it("applies a saved 'direct' mode by starting the direct transport", async () => {
    mem.set("gdot.push.mode.v1", "direct");

    const ctrl = await launchApp(makeProfile(DEFAULT_PROFILE_ID));
    await settle();

    expect(ctrl.getState().mode).toBe("direct");
    expect(ctrl.getState().activeTransport).toBe("direct_ws");
    expect(ctrl.getState().fallbackReason).toBe("manual_direct_mode");
  });

  it("does not read another profile's saved mode", async () => {
    const other = makeProfile(newProfileId());
    mem.set("gdot.push.mode.v1", "off"); // default profile's value
    mem.set(`gdot.push.mode.p.${other.id}.v1`, "direct");

    const ctrl = await launchApp(other);
    await settle();
    expect(ctrl.getState().mode).toBe("direct");

    mem.delete(`gdot.push.mode.p.${other.id}.v1`);
    const ctrl2 = await launchApp(other);
    await settle();
    expect(ctrl2.getState().mode).toBe("auto");
    expect(mem.get("gdot.push.mode.v1")).toBe("off");
  });

  it("migrates the legacy global gdot_push_mode_v1 value on startup and applies it", async () => {
    mem.set(LEGACY_PUSH_MODE_STORAGE_KEY, "direct");

    const ctrl = await launchApp(makeProfile(DEFAULT_PROFILE_ID));
    await settle();

    expect(ctrl.getState().mode).toBe("direct");
    expect(ctrl.getState().fallbackReason).toBe("manual_direct_mode");
    expect(mem.get("gdot.push.mode.v1")).toBe("direct");
    expect(mem.has(LEGACY_PUSH_MODE_STORAGE_KEY)).toBe(false);
  });

  it("does not overwrite a mode the user picked while the startup load was still reading", async () => {
    mem.set("gdot.push.mode.v1", "off");
    let release: () => void = () => undefined;
    readGate.current = new Promise<void>((r) => {
      release = r;
    });
    const readStarted = new Promise<void>((r) => {
      readGate.onRead = r;
    });

    const ctrl = await launchApp(makeProfile(DEFAULT_PROFILE_ID));
    await readStarted; // the startup load has read the old "off" but not applied it yet
    await ctrl.setMode("direct");
    release();
    readGate.current = null;
    await settle();

    expect(ctrl.getState().mode).toBe("direct");
    expect(mem.get("gdot.push.mode.v1")).toBe("direct");
  });

  it("startup survives a storage failure and keeps the default mode", async () => {
    const storage = (await import("@react-native-async-storage/async-storage")).default;
    vi.mocked(storage.getItem).mockRejectedValue(new Error("storage unavailable"));

    const ctrl = await launchApp(makeProfile(DEFAULT_PROFILE_ID));
    await settle();
    expect(ctrl.getState().mode).toBe("auto");
  });
});
