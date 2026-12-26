import AsyncStorage from "@react-native-async-storage/async-storage";

/** Legacy plaintext AsyncStorage keys from removed account/chat Zustand stores (N4-12). */
export const LEGACY_ACCOUNT_ASYNC_STORAGE_KEYS = [
  "smash_chats_v1",
  "smash_contacts_v1",
  "gdot_messages_store_v1",
  "messages-storage",
  "gdot_input_store_v1",
  "input-storage",
] as const;

const LEGACY_KEYS: readonly string[] = [
  ...LEGACY_ACCOUNT_ASYNC_STORAGE_KEYS,
  "gdot_profile_prefs_v1",
  "smash_media_prefs_v1",
];

/** Removes leftover plaintext chat/contact/message/draft keys on upgraded devices. */
export async function clearLegacyAccountAsyncStorage(): Promise<void> {
  try {
    const allKeys = await AsyncStorage.getAllKeys();
    const toRemove = allKeys.filter(
      (k) =>
        (LEGACY_ACCOUNT_ASYNC_STORAGE_KEYS as readonly string[]).includes(k) ||
        k.startsWith("gdot_messages") ||
        k.startsWith("gdot_input") ||
        k.startsWith("gdot_sealed_v1_") ||
        k.startsWith("gdot.sk.share.") ||
        k === "smash_auth_v1" ||
        k.startsWith("smash_auth_v1.p."),
    );
    if (toRemove.length > 0) {
      await AsyncStorage.multiRemove(toRemove);
    }
  } catch {
    // Non-fatal on first launch or sign-out
  }
}

/** One-time cleanup of plaintext persisted before SQLCipher migration. */
export async function clearLegacyAsyncStorage(): Promise<void> {
  try {
    const allKeys = await AsyncStorage.getAllKeys();
    const toRemove = allKeys.filter(
      (k) =>
        LEGACY_KEYS.includes(k) ||
        k.startsWith("gdot_messages") ||
        k.startsWith("gdot_input") ||
        k.startsWith("gdot_sealed_v1_") ||
        k.startsWith("gdot.sk.share."),
    );
    if (toRemove.length > 0) {
      await AsyncStorage.multiRemove(toRemove);
    }
  } catch {
    // Non-fatal on first launch
  }
}
