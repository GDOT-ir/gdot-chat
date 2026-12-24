/**
 * SEC-18: encrypted-at-rest storage for the local crash report ring buffer.
 *
 * The buffer is never written to AsyncStorage as plaintext. A random 32-byte AES-256-GCM key is
 * kept in the hardware-backed keychain / Android Keystore (expo-secure-store) and AsyncStorage
 * only ever holds an authenticated v2 envelope (random 12-byte IV + ciphertext + tag).
 *
 * When SecureStore is unavailable or fails (web, keystore not ready, device locked before first
 * unlock), the buffer lives only in RAM (memory ring buffer) — never plaintext on disk.
 *
 * The legacy plaintext key from before SEC-18 (gdot_crash_reports_v1) is deleted on every access
 * and on app start.
 */
import AsyncStorage from "@react-native-async-storage/async-storage";
import * as ExpoCrypto from "expo-crypto";
import { gcm } from "@noble/ciphers/aes.js";
import * as SecureStore from "expo-secure-store";

import { base64ToBytes, bytesToBase64 } from "@/lib/crypto/encoding";

/** Legacy plaintext key (pre SEC-18). Only ever removed, never written. */
export const CRASH_REPORTS_LEGACY_STORAGE_KEY = "gdot_crash_reports_v1";
/** AsyncStorage key holding the encrypted v2 envelope. */
export const CRASH_REPORTS_ENC_STORAGE_KEY = "gdot_crash_reports_enc_v2";
/** SecureStore key holding the base64 AES-256-GCM key. */
export const CRASH_REPORTS_KEY_SECURE_KEY = "gdot_crash_key_v1";

const KEY_BYTES = 32;
const IV_BYTES = 12;
const ENVELOPE_VERSION = 2;
/** Binds ciphertext to this purpose so it cannot be swapped with another blob. */
const AAD = new TextEncoder().encode("gdot-crash-reports-enc-v2");

const SECURE_OPTS = {
  keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
} as SecureStore.SecureStoreOptions;

export interface CrashStorageAdapter {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
}

/** Minimal SecureStore surface (injectable for tests). */
export interface CrashSecureKeyStore {
  getItemAsync(key: string): Promise<string | null>;
  setItemAsync(key: string, value: string): Promise<void>;
  deleteItemAsync(key: string): Promise<void>;
  isAvailableAsync?(): Promise<boolean>;
}

export interface EncryptedCrashStorageDeps {
  disk?: CrashStorageAdapter;
  secure?: CrashSecureKeyStore;
  randomBytes?: (n: number) => Uint8Array;
}

interface EnvelopeV2 {
  v: 2;
  iv: string;
  ct: string;
}

export class CrashRandomUnavailableError extends Error {
  constructor() {
    super("No cryptographically secure random source is available");
    this.name = "CrashRandomUnavailableError";
  }
}

/**
 * CSPRNG bytes: globalThis.crypto.getRandomValues, else expo-crypto. Never Math.random().
 * Throws {@link CrashRandomUnavailableError} when neither exists (callers fail closed).
 */
export function secureRandomBytes(n: number): Uint8Array {
  const out = new Uint8Array(n);
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    globalThis.crypto.getRandomValues(out);
    return out;
  }
  try {
    const expoCrypto = ExpoCrypto as unknown as {
      getRandomBytes?: (byteCount: number) => Uint8Array;
      getRandomValues?: <T extends ArrayBufferView>(a: T) => T;
    };
    if (typeof expoCrypto.getRandomValues === "function") {
      expoCrypto.getRandomValues(out);
      return out;
    }
    if (typeof expoCrypto.getRandomBytes === "function") {
      const bytes = expoCrypto.getRandomBytes(n);
      if (bytes && bytes.byteLength === n) {
        out.set(bytes);
        return out;
      }
    }
  } catch {
    // fall through
  }
  throw new CrashRandomUnavailableError();
}

const expoSecureKeyStore: CrashSecureKeyStore = {
  getItemAsync: (key) => SecureStore.getItemAsync(key, SECURE_OPTS),
  setItemAsync: (key, value) => SecureStore.setItemAsync(key, value, SECURE_OPTS),
  deleteItemAsync: (key) => SecureStore.deleteItemAsync(key, SECURE_OPTS),
  isAvailableAsync: () =>
    typeof SecureStore.isAvailableAsync === "function"
      ? SecureStore.isAvailableAsync()
      : Promise.resolve(true),
};

/** In-memory key/value store (RAM only). */
export function memoryCrashStorage(): CrashStorageAdapter & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: async (k) => map.get(k) ?? null,
    setItem: async (k, v) => void map.set(k, v),
    removeItem: async (k) => void map.delete(k),
  };
}

function parseEnvelope(raw: string): EnvelopeV2 | null {
  try {
    const o = JSON.parse(raw) as Partial<EnvelopeV2>;
    if (o && o.v === ENVELOPE_VERSION && typeof o.iv === "string" && typeof o.ct === "string") {
      return { v: 2, iv: o.iv, ct: o.ct };
    }
  } catch {
    // corrupt
  }
  return null;
}

export interface EncryptedCrashStorage extends CrashStorageAdapter {
  /** Deletes legacy plaintext + encrypted blob + SecureStore key + RAM copy. */
  wipe(): Promise<void>;
  /** Removes the legacy plaintext key if present. */
  purgeLegacy(): Promise<void>;
  /** "encrypted" after a successful SecureStore-backed op, "memory" when falling back to RAM. */
  mode(): "unknown" | "encrypted" | "memory";
}

export function createEncryptedCrashStorage(
  deps: EncryptedCrashStorageDeps = {},
): EncryptedCrashStorage {
  const disk: CrashStorageAdapter = deps.disk ?? AsyncStorage;
  const secure: CrashSecureKeyStore = deps.secure ?? expoSecureKeyStore;
  const randomBytes = deps.randomBytes ?? secureRandomBytes;

  let memoryValue: string | null = null;
  let mode: "unknown" | "encrypted" | "memory" = "unknown";
  let chain: Promise<unknown> = Promise.resolve();

  /** Serialize read-modify-write sequences so concurrent crashes don't lose entries. */
  function serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = chain.then(fn, fn);
    chain = run.catch(() => undefined);
    return run;
  }

  async function purgeLegacy(): Promise<void> {
    try {
      await disk.removeItem(CRASH_REPORTS_LEGACY_STORAGE_KEY);
    } catch {
      // best effort
    }
  }

  /** Returns the AES key, or null when SecureStore cannot be used (→ RAM fallback). */
  async function loadOrCreateKey(create: boolean): Promise<Uint8Array | null> {
    try {
      if (secure.isAvailableAsync && !(await secure.isAvailableAsync())) return null;
      const existing = await secure.getItemAsync(CRASH_REPORTS_KEY_SECURE_KEY);
      if (existing) {
        const key = base64ToBytes(existing);
        if (key.byteLength === KEY_BYTES) return key;
        // Corrupt key: drop it (and the blob it protected) and make a fresh one.
        await secure.deleteItemAsync(CRASH_REPORTS_KEY_SECURE_KEY);
      }
      if (!create) return null;
      const key = randomBytes(KEY_BYTES);
      await secure.setItemAsync(CRASH_REPORTS_KEY_SECURE_KEY, bytesToBase64(key));
      return key;
    } catch {
      return null;
    }
  }

  function encrypt(key: Uint8Array, plain: string): string {
    const iv = randomBytes(IV_BYTES);
    const ct = gcm(key, iv, AAD).encrypt(new TextEncoder().encode(plain));
    const env: EnvelopeV2 = { v: 2, iv: bytesToBase64(iv), ct: bytesToBase64(ct) };
    return JSON.stringify(env);
  }

  function decrypt(key: Uint8Array, env: EnvelopeV2): string {
    const iv = base64ToBytes(env.iv);
    if (iv.byteLength !== IV_BYTES) throw new Error("bad iv");
    const plain = gcm(key, iv, AAD).decrypt(base64ToBytes(env.ct));
    return new TextDecoder().decode(plain);
  }

  async function getItem(): Promise<string | null> {
    return serial(async () => {
      await purgeLegacy();
      let raw: string | null = null;
      try {
        raw = await disk.getItem(CRASH_REPORTS_ENC_STORAGE_KEY);
      } catch {
        raw = null;
      }
      if (!raw) {
        // Nothing on disk: report the RAM copy (used while SecureStore was unavailable).
        return memoryValue;
      }
      const env = parseEnvelope(raw);
      const key = env ? await loadOrCreateKey(false) : null;
      if (!env) {
        await disk.removeItem(CRASH_REPORTS_ENC_STORAGE_KEY).catch(() => undefined);
        return memoryValue;
      }
      if (!key) {
        // Keystore locked/unavailable: keep the ciphertext for later, serve RAM copy.
        mode = "memory";
        return memoryValue;
      }
      try {
        const plain = decrypt(key, env);
        mode = "encrypted";
        return plain;
      } catch {
        // Tampered or encrypted under a rotated key: discard.
        await disk.removeItem(CRASH_REPORTS_ENC_STORAGE_KEY).catch(() => undefined);
        return memoryValue;
      }
    });
  }

  async function setItem(_key: string, value: string): Promise<void> {
    return serial(async () => {
      await purgeLegacy();
      const key = await loadOrCreateKey(true);
      if (key) {
        try {
          await disk.setItem(CRASH_REPORTS_ENC_STORAGE_KEY, encrypt(key, value));
          memoryValue = null;
          mode = "encrypted";
          return;
        } catch {
          // Disk write or encryption failed → RAM only.
        }
      }
      mode = "memory";
      memoryValue = value;
    });
  }

  async function removeItem(): Promise<void> {
    return serial(async () => {
      memoryValue = null;
      await purgeLegacy();
      try {
        await disk.removeItem(CRASH_REPORTS_ENC_STORAGE_KEY);
      } catch {
        // best effort
      }
    });
  }

  async function wipe(): Promise<void> {
    return serial(async () => {
      memoryValue = null;
      mode = "unknown";
      await purgeLegacy();
      try {
        await disk.removeItem(CRASH_REPORTS_ENC_STORAGE_KEY);
      } catch {
        // best effort
      }
      try {
        await secure.deleteItemAsync(CRASH_REPORTS_KEY_SECURE_KEY);
      } catch {
        // best effort
      }
    });
  }

  return {
    getItem: () => getItem(),
    setItem: (_k, v) => setItem(_k, v),
    removeItem: () => removeItem(),
    wipe,
    purgeLegacy,
    mode: () => mode,
  };
}

/** App-wide encrypted crash storage used by the default crash reporter. */
export const encryptedCrashStorage = createEncryptedCrashStorage();

/** Startup purge of the legacy plaintext crash key (called from installGlobalCrashHandler). */
export function purgeLegacyCrashReports(): Promise<void> {
  return encryptedCrashStorage.purgeLegacy();
}
