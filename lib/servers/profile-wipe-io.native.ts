/**
 * Round 4: on-device storage operations for wiping a profile that is NOT running (its database is
 * closed in this runtime, so files can simply be deleted).
 */
import AsyncStorage from "@react-native-async-storage/async-storage";
import { Directory, Paths } from "expo-file-system";
import * as SecureStore from "expo-secure-store";
import * as SQLite from "expo-sqlite";

import { removeSqliteSidecarFiles } from "@/lib/db/sqlite-sidecar-files";

import type { ProfileWipeDeps } from "./profile-wipe";

export function profileWipeIo(hw: { deleteAll(aliases: readonly string[]): Promise<void> }): ProfileWipeDeps {
  return {
    async deleteDatabaseFile(name) {
      try {
        await SQLite.deleteDatabaseAsync(name);
      } catch (e) {
        if (!/not found|does not exist|no such file/i.test(e instanceof Error ? e.message : String(e))) throw e;
      }
      await removeSqliteSidecarFiles(name);
    },
    deleteHardwareKey: (alias) => hw.deleteAll([alias]),
    async deleteDirectory(root, name) {
      // expo-file-system's Directory typing lacks exists/delete in this SDK (same cast as chunk-file).
      const dir = new Directory(root === "document" ? Paths.document : Paths.cache, name) as unknown as { exists: boolean; delete(): void };
      if (dir.exists) dir.delete();
    },
    secureDelete: (key) => SecureStore.deleteItemAsync(key),
    asyncKeys: () => AsyncStorage.getAllKeys(),
    asyncRemove: (keys) => AsyncStorage.multiRemove(keys),
  };
}
