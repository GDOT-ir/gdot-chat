import fs from "node:fs";
import path from "node:path";

import AsyncStorage from "@react-native-async-storage/async-storage";

import { signOutApp } from "@/lib/providers/auth-provider";
import { ALL_STORES, resetAllStores } from "@/stores/reset-all-stores";
import { useMediaStore } from "@/stores/media-store";
import { useRecordingStore } from "@/stores/recording-store";
import { useSettingsStore } from "@/stores/settings-store";
import { mockAppServices } from "./helpers";

type AnyStore = { getState(): unknown; getInitialState(): unknown; setState(s: unknown): void };

describe("SEC-04: every zustand store is reset", () => {
  it("ALL_STORES lists every store defined in stores/", () => {
    const dir = path.join(__dirname, "../../stores");
    const defined = new Set<string>();
    for (const file of fs.readdirSync(dir).filter((f) => f.endsWith(".ts"))) {
      const src = fs.readFileSync(path.join(dir, file), "utf8");
      for (const m of src.matchAll(/export const (use\w+Store)\s*=\s*create/g)) defined.add(m[1]!);
    }
    expect(defined.size).toBeGreaterThanOrEqual(5);
    const modules = Object.values(ALL_STORES);
    for (const file of fs.readdirSync(dir).filter((f) => f.endsWith(".ts") && f !== "reset-all-stores.ts")) {
      const mod = require(path.join(dir, file)) as Record<string, unknown>;
      for (const [name, value] of Object.entries(mod)) {
        if (defined.has(name)) expect(modules).toContain(value);
      }
    }
  });

  it("resets state and deletes persisted copies", async () => {
    // Seed legacy pre-SQLCipher plaintext keys to verify resetAllStores purges them too.
    await AsyncStorage.setItem("smash_chats_v1", JSON.stringify({ state: { chats: [{ id: "1" }] } }));
    await AsyncStorage.setItem("smash_contacts_v1", JSON.stringify({ state: { contacts: [{ id: "1" }] } }));
    await AsyncStorage.setItem("gdot_messages_store_v1", JSON.stringify({ state: {} }));
    useSettingsStore.setState({ toggles: { "x-test": true } } as never);
    useMediaStore.setState({ autoDownloadPolicy: "never" } as never);
    useRecordingStore.setState({ recordingChatId: "chat-leaked", recordingElapsedMs: 1500, recordingLocked: true });
    await new Promise((r) => setTimeout(r, 0)); // let persist write
    const persistedBefore = await AsyncStorage.getAllKeys();
    expect(persistedBefore.length).toBeGreaterThan(0);

    await resetAllStores();

    for (const store of Object.values(ALL_STORES) as unknown as AnyStore[]) {
      expect(store.getState()).toEqual(store.getInitialState());
    }
    const persistedAfter = await AsyncStorage.getAllKeys();
    for (const key of ["smash_settings_v1", "smash_chats_v1", "smash_contacts_v1", "gdot_messages_store_v1", "smash_media_prefs_v1"]) {
      expect(persistedAfter).not.toContain(key);
    }
  });
});

describe("SEC-04: signOutApp wires every wipe step to the real services", () => {
  it("calls logout, stops sync, deletes DB + KEK + hardware keys + media, clears tokens, resets memory, locks", async () => {
    const order: string[] = [];
    const mark = (name: string) => jest.fn(async () => void order.push(name));
    const services = mockAppServices({
      authApi: { logout: mark("logout") },
      authStore: {
        getRefreshToken: jest.fn(async () => "r.token"),
        clear: mark("clear-tokens"),
      },
      pendingRevokes: { add: mark("queue"), list: jest.fn(async () => []), remove: jest.fn() },
      syncService: { stop: mark("stop-sync") },
      db: { deleteDatabase: mark("delete-db") },
      kekManager: { wipeKek: mark("wipe-kek"), clearCachedPassphrase: jest.fn() },
      hardwareKeys: { deleteAll: mark("delete-hardware-keys") },
      cryptoKeyStore: { forgetCachedIdentityKey: jest.fn(() => void order.push("forget-identity-key")) },
      mediaVault: { wipeAll: mark("wipe-media") },
      groupSenderKeyService: { resetLocalState: jest.fn(() => void order.push("reset-memory")) },
      mediaTransfer: { clearAnonymousUploadTokens: jest.fn() },
      appLockStore: { lock: jest.fn(() => void order.push("lock")) },
    } as never);

    const result = await signOutApp(services);

    // No account identity on this (mock) phone: no self-removal to sign, so the server logout runs.
    expect(result).toEqual({ server: "revoked", failures: [], selfRemoval: "not-listed" });
    expect(order).toEqual([
      "logout",
      "stop-sync",
      "delete-db",
      "wipe-kek",
      "delete-hardware-keys",
      "wipe-media",
      "clear-tokens",
      "reset-memory",
      "forget-identity-key",
      "lock",
    ]);
    expect(services.kekManager.clearCachedPassphrase).toHaveBeenCalled();
    expect(services.mediaTransfer.clearAnonymousUploadTokens).toHaveBeenCalled();
  });
});
