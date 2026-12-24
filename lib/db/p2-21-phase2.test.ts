import fs from "node:fs";
import path from "node:path";
import * as SQLite from "expo-sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  derivePinKeyCalibrated,
  unwrapKekWithPinBytes,
  wrapKekWithPin,
} from "@/lib/crypto/pin-kek";
import { SqlCipherDatabase } from "@/lib/db/database.native";
import {
  BIO_SECRET_ALIAS,
  KekManager,
  type BiometricByteStore,
} from "@/lib/db/kek-manager";
import {
  SECURE_STORE_KEK_BIO_FORMAT_KEY,
  SECURE_STORE_KEK_KEY,
} from "@/lib/db/constants";
import { bytesToAsciiHexBytes, bytesToHex } from "@/lib/db/sql-utils";
import { profileDbKey, profileDbKeyBytes } from "@/lib/servers/profile-namespace";
import { DEFAULT_PROFILE_ID } from "@/lib/servers/profile-types";
import { useFastPinKdf, useRealPinKdf } from "@/lib/test/fast-pin-kdf";


const secureStoreData = vi.hoisted(() => new Map<string, string>());

vi.mock("expo-secure-store", () => ({
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 0,
  getItemAsync: vi.fn(async (k: string) => secureStoreData.get(k) ?? null),
  setItemAsync: vi.fn(async (k: string, v: string) => {
    secureStoreData.set(k, v);
  }),
  deleteItemAsync: vi.fn(async (k: string) => {
    secureStoreData.delete(k);
  }),
}));

vi.mock("expo-crypto", () => ({
  getRandomBytes: (n: number) => {
    const out = new Uint8Array(n);
    globalThis.crypto.getRandomValues(out);
    return out;
  },
}));

vi.mock("@/lib/auth/biometric-capability", () => ({
  assertStrongBiometricForSecureStore: vi.fn(async () => undefined),
  getBiometricCapability: vi.fn(async () => ({
    usable: true,
    hasHardware: true,
    isEnrolled: true,
    strong: true,
  })),
  mapSecureStoreAuthError: (e: unknown) => e,
}));

const sqliteMock = vi.hoisted(() => ({
  applyKeyBytesCalls: [] as { bytesSnapshot: Uint8Array; rawRef: Uint8Array }[],
  execCalls: [] as string[],
  hasApplyKeyBytes: true,
  applyKeyBytesError: null as Error | null,
}));

vi.mock("expo-sqlite", () => ({
  openDatabaseAsync: vi.fn(async () => {
    const handle: Record<string, unknown> = {
      execAsync: vi.fn(async (sql: string) => {
        sqliteMock.execCalls.push(sql);
      }),
      getFirstAsync: vi.fn(async (sql: string) =>
        sql === "PRAGMA secure_delete" ? { secure_delete: 1 } : { c: 1 },
      ),
      getAllAsync: vi.fn(async () => []),
      runAsync: vi.fn(async () => ({ changes: 0, lastInsertRowId: 0 })),
      closeAsync: vi.fn(async () => undefined),
    };
    if (sqliteMock.hasApplyKeyBytes) {
      handle.applyKeyBytesAsync = vi.fn(async (keyBytes: Uint8Array) => {
        sqliteMock.applyKeyBytesCalls.push({
          bytesSnapshot: Uint8Array.from(keyBytes),
          rawRef: keyBytes,
        });
        if (sqliteMock.applyKeyBytesError) {
          const err = sqliteMock.applyKeyBytesError;
          sqliteMock.applyKeyBytesError = null;
          throw err;
        }
      });
    }
    return handle;
  }),
  deleteDatabaseAsync: vi.fn(async () => undefined),
}));

vi.mock("@/lib/db/migration-runner", () => ({
  MigrationRunner: class {
    async runMigrations() {}
  },
}));

function makeMemoryBioByteStore(): BiometricByteStore & { map: Map<string, Uint8Array> } {
  const map = new Map<string, Uint8Array>();
  return {
    map,
    saveBiometricSecret: vi.fn(async (alias: string, secret: Uint8Array) => {
      map.set(alias, Uint8Array.from(secret));
    }),
    readBiometricSecret: vi.fn(async (alias: string) => {
      const v = map.get(alias);
      return v ? Uint8Array.from(v) : null;
    }),
    hasBiometricSecret: vi.fn(async (alias: string) => map.has(alias)),
    deleteBiometricSecret: vi.fn(async (alias: string) => {
      map.delete(alias);
    }),
  };
}

describe("P2-21 Option 1 + 2A (SEC-09 Phase 2)", () => {
  beforeEach(() => {
    secureStoreData.clear();
    sqliteMock.applyKeyBytesCalls.length = 0;
    sqliteMock.execCalls.length = 0;
    sqliteMock.hasApplyKeyBytes = true;
    sqliteMock.applyKeyBytesError = null;
    vi.clearAllMocks();
    useFastPinKdf();
  });

  afterEach(() => {
    useRealPinKdf();
  });

  it("bytesToAsciiHexBytes & profileDbKeyBytes match PRAGMA key bytes 100% for default and custom profiles", () => {
    const rawKey = new Uint8Array(32);
    globalThis.crypto.getRandomValues(rawKey);
    const hexStr = bytesToHex(rawKey);

    const asciiBytes = bytesToAsciiHexBytes(rawKey);
    expect(asciiBytes).toEqual(new TextEncoder().encode(hexStr));

    const defaultBytes = profileDbKeyBytes(rawKey, DEFAULT_PROFILE_ID);
    expect(defaultBytes).toEqual(new TextEncoder().encode(profileDbKey(hexStr, DEFAULT_PROFILE_ID)));

    const profileId = "0123456789abcdef0123456789abcdef";
    const profileBytes = profileDbKeyBytes(rawKey, profileId);
    expect(profileBytes).toEqual(new TextEncoder().encode(profileDbKey(hexStr, profileId)));
  });

  it("pin-kek accepts Uint8Array PIN & Uint8Array KEK and unwraps directly to raw bytes", async () => {
    const kek = new Uint8Array(32);
    globalThis.crypto.getRandomValues(kek);
    const pinBytes = new TextEncoder().encode("12345678");

    const blob = await wrapKekWithPin(kek, pinBytes, { N: 2 ** 15, r: 8, p: 1, dkLen: 32 });
    const unwrapped = await unwrapKekWithPinBytes(blob, pinBytes);
    expect(unwrapped).toEqual(kek);

    // Calibrated derivation also works with Uint8Array PIN
    const salt = new Uint8Array(16).fill(7);
    const derived = await derivePinKeyCalibrated(pinBytes, salt);
    expect(derived.key.length).toBe(32);
    derived.key.fill(0);
    unwrapped.fill(0);
    pinBytes.fill(0);
  });

  it("SqlCipherDatabase.open uses applyKeyBytesAsync with exact bytes and zeroes buffer in finally (success & error)", async () => {
    const rawKey = new Uint8Array(32);
    globalThis.crypto.getRandomValues(rawKey);
    const expected = profileDbKeyBytes(rawKey, DEFAULT_PROFILE_ID);

    const db = new SqlCipherDatabase(async () => 0, DEFAULT_PROFILE_ID);
    await db.open(rawKey);

    expect(sqliteMock.applyKeyBytesCalls).toHaveLength(1);
    expect(sqliteMock.applyKeyBytesCalls[0]!.bytesSnapshot).toEqual(expected);
    // Buffer passed to native bridge must be zeroed immediately in finally.
    expect(Array.from(sqliteMock.applyKeyBytesCalls[0]!.rawRef).every((b) => b === 0)).toBe(true);
    // Never issued a PRAGMA key SQL string.
    expect(sqliteMock.execCalls.some((s) => /PRAGMA key/i.test(s))).toBe(false);
    await db.close();

    // Error path: buffer is STILL zeroed even when applyKeyBytesAsync throws.
    sqliteMock.applyKeyBytesCalls.length = 0;
    sqliteMock.applyKeyBytesError = new Error("bad key");
    const db2 = new SqlCipherDatabase(async () => 0, DEFAULT_PROFILE_ID);
    await expect(db2.open(rawKey)).rejects.toThrow("bad key");
    expect(sqliteMock.applyKeyBytesCalls).toHaveLength(1);
    expect(Array.from(sqliteMock.applyKeyBytesCalls[0]!.rawRef).every((b) => b === 0)).toBe(true);
  });

  it("SqlCipherDatabase.open falls back to PRAGMA key only when applyKeyBytesAsync is unavailable", async () => {
    sqliteMock.hasApplyKeyBytes = false;
    const rawKey = new Uint8Array(32).fill(0xab);
    const db = new SqlCipherDatabase(async () => 0, DEFAULT_PROFILE_ID);
    await db.open(rawKey);
    expect(sqliteMock.execCalls.some((s) => s === `PRAGMA key = '${bytesToHex(rawKey)}'`)).toBe(true);
    await db.close();
  });

  it("KekManager stores biometric P as raw bytes in BiometricByteStore and migrates legacy SecureStore p1 entries", async () => {
    const bioStore = makeMemoryBioByteStore();
    const kek = new KekManager({ biometricByteStore: bioStore });
    const pinBytes = new TextEncoder().encode("87654321");

    const created = await kek.createKek(pinBytes, { biometric: true });
    expect(created.biometricEnabled).toBe(true);
    expect(bioStore.map.has(BIO_SECRET_ALIAS)).toBe(true);
    expect(secureStoreData.get(SECURE_STORE_KEK_BIO_FORMAT_KEY)).toBe("p2");
    // Legacy SecureStore hex key is NOT written when BiometricByteStore is active.
    expect(secureStoreData.has(SECURE_STORE_KEK_KEY)).toBe(false);

    // Clear cache & unlock via raw-byte biometric store.
    kek.clearCachedPassphrase();
    const kFromBio = await kek.getKeyBytesForDb();
    expect(kFromBio.length).toBe(32);

    // Verify PIN unlock returns the exact same 32-byte key.
    kek.clearCachedPassphrase();
    const kFromPin = await kek.getKeyBytesForDb({ pin: pinBytes });
    expect(kFromPin).toEqual(kFromBio);

    // Simulate legacy p1 SecureStore entry -> verify seamless one-time migration to p2!
    const savedP = Uint8Array.from(bioStore.map.get(BIO_SECRET_ALIAS)!);
    bioStore.map.clear();
    secureStoreData.set(SECURE_STORE_KEK_KEY, "p1:" + bytesToHex(savedP));
    secureStoreData.set(SECURE_STORE_KEK_BIO_FORMAT_KEY, "p1");
    kek.clearCachedPassphrase();

    const kMigrated = await kek.getKeyBytesForDb();
    expect(kMigrated).toEqual(kFromBio);
    expect(bioStore.map.has(BIO_SECRET_ALIAS)).toBe(true);
    expect(secureStoreData.get(SECURE_STORE_KEK_BIO_FORMAT_KEY)).toBe("p2");
    expect(secureStoreData.has(SECURE_STORE_KEK_KEY)).toBe(false);

    // Wipe deletes biometric byte store entry too.
    await kek.wipeKek();
    expect(bioStore.map.has(BIO_SECRET_ALIAS)).toBe(false);
    kFromBio.fill(0);
    kFromPin.fill(0);
    kMigrated.fill(0);
    savedP.fill(0);
  });

  it("patches/expo-sqlite+58.0.20.patch exists and contains Android, iOS, and JS/TS native key bridge", () => {
    const patchPath = path.resolve(process.cwd(), "patches/expo-sqlite+58.0.20.patch");
    expect(fs.existsSync(patchPath)).toBe(true);
    const content = fs.readFileSync(patchPath, "utf8");
    expect(content).toContain("exsqlite3_key_v2");
    expect(content).toContain("exsqlite3_rekey_v2");
    expect(content).toContain("applyKeyBytesAsync");
    expect(content).toContain("rekeyBytesAsync");
    expect(content).toContain("SQLITE_HAS_CODEC");
    expect(content).toContain("secureZeroKeyBuffer");
    expect(content).toContain("resetBytes");
  });
});
