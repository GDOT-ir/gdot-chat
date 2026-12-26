/**
 * FEAT-37 security:check regression guard:
 * 1. Zero active smash_* storage keys remain in production code (only explicit legacy cleanup /
 *    SEC-45 migration removal modules may mention retired smash_* names).
 * 2. All four UI preference stores (settings, media, theme, composer) are isolated per profile
 *    under ACCOUNT_ASYNC_PREFIXES ("gdot.prefs."), included in ACCOUNT_STORE_NAMES, and wiped
 *    independently by wipeProfileStorage without affecting other profiles.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { __setActiveProfileForTests } from "@/lib/servers/active-profile";
import { ACCOUNT_ASYNC_PREFIXES, namesFor } from "@/lib/servers/profile-namespace";
import { DEFAULT_PROFILE_ID, newProfileId, type ServerProfile } from "@/lib/servers/profile-types";
import { wipeProfileStorage } from "@/lib/servers/profile-wipe";
import {
  PROFILE_PREF_KEYS,
  PROFILE_PREFS_PREFIX,
  profilePrefsStorage,
  resolveProfilePrefName,
} from "@/lib/storage/profile-prefs-storage";

const mockBacking = new Map<string, string>();
vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: async (k: string) => mockBacking.get(k) ?? null,
    setItem: async (k: string, v: string) => {
      mockBacking.set(k, v);
    },
    removeItem: async (k: string) => {
      mockBacking.delete(k);
    },
    getAllKeys: async () => [...mockBacking.keys()],
    multiRemove: async (keys: string[]) => {
      for (const k of keys) mockBacking.delete(k);
    },
  },
}));

const REPO_ROOT = path.resolve(__dirname, "../..");
const SCAN_DIRS = ["app", "components", "constants", "hooks", "lib", "stores"] as const;
const LEGACY_REMOVAL_ONLY_FILES = new Set([
  "lib/db/clear-legacy-storage.ts",
  "lib/session/legacy-auth-migration.ts",
  "lib/servers/profile-namespace.ts",
  "lib/security/async-storage-audit.allowlist.ts",
]);

function walk(dir: string, out: string[]): void {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of entries) {
    const full = path.join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) {
      if (name === "node_modules" || name === "__tests__") continue;
      walk(full, out);
    } else if (/\.(?:ts|tsx|js|jsx|mjs)$/.test(name) && !/\.test\./.test(name)) {
      out.push(path.relative(REPO_ROOT, full).replace(/\\/g, "/"));
    }
  }
}

function makeProfile(id: string): ServerProfile {
  const host = id === DEFAULT_PROFILE_ID ? "a.example.org" : "b.example.org";
  return {
    id,
    displayName: id === DEFAULT_PROFILE_ID ? "Default" : "Secondary",
    baseUrl: "https://" + host,
    serverId: null,
    pins: [],
    backupPins: [],
    pinMode: "anchor",
    trustMode: "pinned",
    rotationSeq: 0,
    ktPublicKey: null,
    loginOrigin: "https://" + host,
    minClientVersion: null,
    createdAt: 1,
    lastUsedAt: 1,
    accountCreated: true,
  };
}

describe("FEAT-37: multi-profile preference isolation & smash_* key removal", () => {
  afterEach(() => {
    __setActiveProfileForTests(null);
    mockBacking.clear();
  });

  it("has zero active smash_* storage keys in production code outside legacy cleanup/migration files", () => {
    const files: string[] = [];
    for (const d of SCAN_DIRS) walk(path.join(REPO_ROOT, d), files);
    const offenders: string[] = [];
    for (const rel of files) {
      if (LEGACY_REMOVAL_ONLY_FILES.has(rel)) continue;
      const src = readFileSync(path.join(REPO_ROOT, rel), "utf8");
      const hits = src.match(/smash_[a-z0-9_]+/gi);
      if (hits) offenders.push(rel + ": " + [...new Set(hits)].join(", "));
    }
    expect(offenders).toEqual([]);
  });

  it("registers gdot.prefs. in ACCOUNT_ASYNC_PREFIXES and all preference stores in ACCOUNT_STORE_NAMES", () => {
    expect(ACCOUNT_ASYNC_PREFIXES).toContain(PROFILE_PREFS_PREFIX);
    const resetSrc = readFileSync(path.join(REPO_ROOT, "stores/reset-all-stores.ts"), "utf8");
    const match = resetSrc.match(/ACCOUNT_STORE_NAMES\s*=\s*\[([^\]]+)\]/);
    expect(match).not.toBeNull();
    const list = match![1];
    for (const storeName of ["input", "media", "settings", "theme"]) {
      expect(list).toContain('"' + storeName + '"');
    }
  });

  it("routes all 4 preference stores through profilePrefsStorage with PROFILE_PREF_KEYS", () => {
    const specs: [string, string][] = [
      ["stores/settings-store.ts", "PROFILE_PREF_KEYS.settings"],
      ["stores/media-store.ts", "PROFILE_PREF_KEYS.media"],
      ["stores/theme-store.ts", "PROFILE_PREF_KEYS.theme"],
      ["stores/input-store.ts", "PROFILE_PREF_KEYS.composer"],
    ];
    for (const [rel, keyExpr] of specs) {
      const src = readFileSync(path.join(REPO_ROOT, rel), "utf8");
      expect(src).toContain("profilePrefsStorage");
      expect(src).toContain(keyExpr);
      expect(src).not.toContain("@react-native-async-storage/async-storage");
    }
  });

  it("isolates settings, media, theme, and composer prefs per profile and wipes only the target profile", async () => {
    const profileA = makeProfile(DEFAULT_PROFILE_ID);
    const profileB = makeProfile(newProfileId());

    __setActiveProfileForTests(profileA);
    await profilePrefsStorage.setItem(PROFILE_PREF_KEYS.settings, '{"a":1}');
    await profilePrefsStorage.setItem(PROFILE_PREF_KEYS.media, '{"a":2}');
    await profilePrefsStorage.setItem(PROFILE_PREF_KEYS.theme, '{"a":3}');
    await profilePrefsStorage.setItem(PROFILE_PREF_KEYS.composer, '{"a":4}');

    __setActiveProfileForTests(profileB);
    expect(await profilePrefsStorage.getItem(PROFILE_PREF_KEYS.settings)).toBeNull();
    expect(await profilePrefsStorage.getItem(PROFILE_PREF_KEYS.media)).toBeNull();
    expect(await profilePrefsStorage.getItem(PROFILE_PREF_KEYS.theme)).toBeNull();
    expect(await profilePrefsStorage.getItem(PROFILE_PREF_KEYS.composer)).toBeNull();

    await profilePrefsStorage.setItem(PROFILE_PREF_KEYS.settings, '{"b":1}');
    await profilePrefsStorage.setItem(PROFILE_PREF_KEYS.theme, '{"b":3}');

    __setActiveProfileForTests(profileA);
    expect(await profilePrefsStorage.getItem(PROFILE_PREF_KEYS.settings)).toBe('{"a":1}');
    expect(await profilePrefsStorage.getItem(PROFILE_PREF_KEYS.theme)).toBe('{"a":3}');

    expect(
      resolveProfilePrefName(
        PROFILE_PREF_KEYS.settings,
        namesFor(DEFAULT_PROFILE_ID).asyncPrefix(PROFILE_PREFS_PREFIX),
      ),
    ).toBe("gdot.prefs.settings_v1");
    expect(
      resolveProfilePrefName(
        PROFILE_PREF_KEYS.settings,
        namesFor(profileB.id).asyncPrefix(PROFILE_PREFS_PREFIX),
      ),
    ).toBe("gdot.prefs.p." + profileB.id + ".settings_v1");

    const wipeDeps = {
      deleteDatabaseFile: async () => undefined,
      deleteHardwareKey: async () => undefined,
      deleteDirectory: async () => undefined,
      secureDelete: async () => undefined,
      asyncKeys: async () => [...mockBacking.keys()],
      asyncRemove: async (keys: string[]) => {
        for (const k of keys) mockBacking.delete(k);
      },
    };
    await wipeProfileStorage(profileA.id, wipeDeps);
    expect(mockBacking.has("gdot.prefs.settings_v1")).toBe(false);
    expect(mockBacking.has("gdot.prefs.media_v1")).toBe(false);
    expect(mockBacking.has("gdot.prefs.theme_v1")).toBe(false);
    expect(mockBacking.has("gdot.prefs.composer_v1")).toBe(false);
    expect(mockBacking.get("gdot.prefs.p." + profileB.id + ".settings_v1")).toBe('{"b":1}');
    expect(mockBacking.get("gdot.prefs.p." + profileB.id + ".theme_v1")).toBe('{"b":3}');

    await wipeProfileStorage(profileB.id, wipeDeps);
    expect(mockBacking.size).toBe(0);
  });
});
