/**
 * Round 4: profile wipe on web / tests — there are no database files, hardware keys or media
 * folders to delete here; keychain and AsyncStorage entries still go.
 */
import AsyncStorage from "@react-native-async-storage/async-storage";
import * as SecureStore from "expo-secure-store";

import type { ProfileWipeDeps } from "./profile-wipe";

export function profileWipeIo(hw: { deleteAll(aliases: readonly string[]): Promise<void> }): ProfileWipeDeps {
  return {
    deleteDatabaseFile: async () => undefined,
    deleteHardwareKey: (alias) => hw.deleteAll([alias]),
    deleteDirectory: async () => undefined,
    secureDelete: async (key) => {
      if (typeof SecureStore.deleteItemAsync === "function") await SecureStore.deleteItemAsync(key);
    },
    asyncKeys: () => AsyncStorage.getAllKeys(),
    asyncRemove: (keys) => AsyncStorage.multiRemove(keys),
  };
}
