import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

const backing = new Map<string, string>();
vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    getAllKeys: vi.fn(async () => [...backing.keys()]),
    getItem: vi.fn(async (k: string) => backing.get(k) ?? null),
    setItem: vi.fn(async (k: string, v: string) => {
      backing.set(k, v);
    }),
    removeItem: vi.fn(async (k: string) => {
      backing.delete(k);
    }),
    multiRemove: vi.fn(async (keys: string[]) => {
      for (const k of keys) backing.delete(k);
    }),
  },
}));

import {
  clearLegacyAccountAsyncStorage,
  clearLegacyAsyncStorage,
  LEGACY_ACCOUNT_ASYNC_STORAGE_KEYS,
} from "@/lib/db/clear-legacy-storage";

const REPO_ROOT = path.resolve(__dirname, "../..");
const STORES_DIR = path.join(REPO_ROOT, "stores");

describe("N4-12: SQLCipher single source of truth (no chat/contact/message/reaction Zustand stores)", () => {
  it("removed legacy chat, contact, message, and reaction Zustand store modules", () => {
    for (const removed of [
      "chats-store.ts",
      "contacts-store.ts",
      "messages-store.ts",
      "reactions-store.ts",
    ]) {
      expect(fs.existsSync(path.join(STORES_DIR, removed))).toBe(false);
    }
  });

  it("persists only non-sensitive UI preferences in AsyncStorage (no chats, contacts, messages, reactions, or drafts)", () => {
    const allowedAsyncStorageKeys = new Set([
      "gdot_composer_prefs_v1",
      "smash_media_prefs_v1",
      "smash_settings_v1",
      "smash_theme_palette_v1",
    ]);

    const storeFiles = fs
      .readdirSync(STORES_DIR)
      .filter((f) => f.endsWith(".ts") && f !== "reset-all-stores.ts");

    for (const file of storeFiles) {
      const src = fs.readFileSync(path.join(STORES_DIR, file), "utf8");
      if (!src.includes("persist(")) continue;
      if (file === "auth-store.ts") continue; // uses SecureStore on native

      // Every persisted UI store must use one of the explicitly audited non-sensitive keys.
      const keyMatches = [...src.matchAll(/["']([a-z0-9_]+_v\d+)["']/g)].map((m) => m[1]!);
      expect(keyMatches.length).toBeGreaterThan(0);
      for (const k of keyMatches) {
        expect(allowedAsyncStorageKeys.has(k)).toBe(true);
      }
    }

    // Specifically verify input-store never persists unsent drafts or focusedChatId.
    const inputSrc = fs.readFileSync(path.join(STORES_DIR, "input-store.ts"), "utf8");
    expect(inputSrc).toMatch(/partialize:\s*\(s\)\s*=>\s*\(\{\s*recordMode:\s*s\.recordMode,\s*recordHintSeen:\s*s\.recordHintSeen\s*\}\)/);
  });

  it("ChatRoom and GroupRoom have zero references to removed Zustand stores", () => {
    for (const room of ["app/ChatRoom.tsx", "app/GroupRoom.tsx"]) {
      const src = fs.readFileSync(path.join(REPO_ROOT, room), "utf8");
      expect(src).not.toContain("stores/messages-store");
      expect(src).not.toContain("stores/reactions-store");
      expect(src).not.toContain("stores/chats-store");
      expect(src).not.toContain("stores/contacts-store");
    }
  });

  it("clearLegacyAccountAsyncStorage purges legacy plaintext keys without touching UI prefs", async () => {
    backing.clear();
    for (const k of LEGACY_ACCOUNT_ASYNC_STORAGE_KEYS) {
      backing.set(k, "legacy-plaintext");
    }
    backing.set("gdot_messages_extra", "legacy");
    backing.set("gdot_input_extra", "legacy");
    backing.set("smash_theme_palette_v1", "dark");
    backing.set("smash_settings_v1", "{}");

    await clearLegacyAccountAsyncStorage();

    for (const k of LEGACY_ACCOUNT_ASYNC_STORAGE_KEYS) {
      expect(backing.has(k)).toBe(false);
    }
    expect(backing.has("gdot_messages_extra")).toBe(false);
    expect(backing.has("gdot_input_extra")).toBe(false);
    expect(backing.get("smash_theme_palette_v1")).toBe("dark");
    expect(backing.get("smash_settings_v1")).toBe("{}");
  });

  it("clearLegacyAsyncStorage also removes smash_chats_v1 and smash_contacts_v1", async () => {
    backing.clear();
    backing.set("smash_chats_v1", "legacy");
    backing.set("smash_contacts_v1", "legacy");
    backing.set("gdot_profile_prefs_v1", "legacy");
    backing.set("smash_theme_palette_v1", "dark");

    await clearLegacyAsyncStorage();

    expect(backing.has("smash_chats_v1")).toBe(false);
    expect(backing.has("smash_contacts_v1")).toBe(false);
    expect(backing.has("gdot_profile_prefs_v1")).toBe(false);
    expect(backing.get("smash_theme_palette_v1")).toBe("dark");
  });
});
