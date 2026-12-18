/**
 * Round 4: the small key/value surface the profile registry needs. The app uses the keychain /
 * Android Keystore-backed expo-secure-store (the list of servers someone uses is sensitive, so it
 * is never written to plain AsyncStorage); tests use the in-memory one.
 */
import * as SecureStore from "expo-secure-store";

export type SecureKv = {
  /** Synchronous read — used once at start-up, before any service is built. */
  getItem(key: string): string | null;
  getItemAsync(key: string): Promise<string | null>;
  setItemAsync(key: string, value: string): Promise<void>;
  deleteItemAsync(key: string): Promise<void>;
};

const OPTS = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY } as SecureStore.SecureStoreOptions;

export const expoSecureKv: SecureKv = {
  getItem(key) {
    try {
      const fn = (SecureStore as { getItem?: (k: string, o?: SecureStore.SecureStoreOptions) => string | null }).getItem;
      return typeof fn === "function" ? (fn(key, OPTS) ?? null) : null;
    } catch {
      return null;
    }
  },
  getItemAsync: (key) => SecureStore.getItemAsync(key, OPTS),
  setItemAsync: (key, value) => SecureStore.setItemAsync(key, value, OPTS),
  deleteItemAsync: (key) => SecureStore.deleteItemAsync(key, OPTS),
};

export function memorySecureKv(initial?: Record<string, string>): SecureKv & { map: Map<string, string> } {
  const map = new Map<string, string>(Object.entries(initial ?? {}));
  return {
    map,
    getItem: (k) => map.get(k) ?? null,
    getItemAsync: async (k) => map.get(k) ?? null,
    setItemAsync: async (k, v) => void map.set(k, v),
    deleteItemAsync: async (k) => void map.delete(k),
  };
}
