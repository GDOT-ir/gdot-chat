/**
 * Raw SQLCipher keys: every open path hands SQLCipher `x'<64 hex>'` for a 256-bit key. The fake
 * engine below models SQLCipher's key handling (raw literal vs PBKDF2 passphrase, and "file is
 * not a database" on a mismatched or missing key). Each test starts from an empty fake disk.
 */
import fs from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { namesFor, profileDbKey, profileSqlCipherKey, profileSqlCipherKeyBytes } from "@/lib/servers/profile-namespace";
import { DEFAULT_PROFILE_ID } from "@/lib/servers/profile-types";

import { SqlCipherDatabase } from "./database.native";
import { bytesToHex, sqlcipherKeyPragma } from "./sql-utils";

const engine = vi.hoisted(() => ({
  files: new Map<string, string>(),
  applied: [] as string[],
  pbkdf2Runs: 0,
  nativeBridge: true,
}));

vi.mock("expo-sqlite", () => {
  const RAW = /^x'([0-9a-fA-F]{64})'$/;
  const effective = (key: string) => {
    const raw = RAW.exec(key);
    if (raw) return `raw:${raw[1]!.toLowerCase()}`;
    engine.pbkdf2Runs++;
    return `kdf:${key}`;
  };
  return {
    openDatabaseAsync: async (name: string) => {
      let key = "plain";
      const apply = (k: string) => {
        engine.applied.push(k);
        key = effective(k);
      };
      const touch = () => {
        const stored = engine.files.get(name);
        if (stored === undefined) engine.files.set(name, key);
        else if (stored !== key) throw new Error("file is not a database");
      };
      return {
        ...(engine.nativeBridge
          ? { applyKeyBytesAsync: async (b: Uint8Array) => apply(new TextDecoder().decode(b)) }
          : {}),
        execAsync: async (sql: string) => {
          const m = /^PRAGMA key = (?:"(.*)"|'(.*)')$/.exec(sql);
          if (m) apply(m[1] ?? m[2]!.replace(/''/g, "'"));
          else if (sql.startsWith("PRAGMA journal_mode")) touch();
        },
        getFirstAsync: async (sql: string) => {
          if (sql === "PRAGMA secure_delete") return { secure_delete: 1 };
          if (sql === "PRAGMA journal_mode") return { journal_mode: "wal" };
          touch();
          return { c: 1 };
        },
        closeAsync: async () => undefined,
      };
    },
    deleteDatabaseAsync: async () => undefined,
  };
});

vi.mock("@/lib/db/migration-runner", () => ({
  MigrationRunner: class {
    async runMigrations() {}
  },
}));

const randomKey = () => globalThis.crypto.getRandomValues(new Uint8Array(32));
const randomProfile = () => bytesToHex(globalThis.crypto.getRandomValues(new Uint8Array(16)));
const text = (b: Uint8Array) => new TextDecoder().decode(b);
const open = (profileId: string) => new SqlCipherDatabase(async () => 0, profileId);
const readRepo = (p: string) => fs.readFileSync(path.resolve(process.cwd(), p), "utf8");
const MOD = "modules/gdot-hardware-keys";

beforeEach(() => {
  engine.files.clear();
  engine.applied.length = 0;
  engine.pbkdf2Runs = 0;
  engine.nativeBridge = true;
});

describe("raw SQLCipher key encoding", () => {
  it("matches the native vault vectors for default and custom profiles", () => {
    const k = Uint8Array.from({ length: 32 }, (_, i) => 0x40 + i);
    const def = "x'404142434445464748494a4b4c4d4e4f505152535455565758595a5b5c5d5e5f'";
    const prof = "x'f3fb669b90502bb0e596dd9863c2e1113ac3e0f908841be8bb61436efc116900'";
    expect(text(profileSqlCipherKeyBytes(k, DEFAULT_PROFILE_ID))).toBe(def);
    expect(text(profileSqlCipherKeyBytes(k, "0123456789abcdef0123456789abcdef"))).toBe(prof);
    const kt = readRepo(`${MOD}/android/src/test/java/expo/modules/gdothardwarekeys/GdotNativeKeyVaultTest.kt`);
    expect(kt).toContain(def);
    expect(kt).toContain(prof);
  });

  it("byte, string and PRAGMA forms agree and the input key is left intact", () => {
    const k = randomKey();
    const hex = bytesToHex(k);
    for (const id of [DEFAULT_PROFILE_ID, randomProfile()]) {
      const expected = `x'${profileDbKey(hex, id)}'`;
      expect(text(profileSqlCipherKeyBytes(k, id))).toBe(expected);
      expect(text(profileSqlCipherKeyBytes(hex, id))).toBe(expected);
      expect(profileSqlCipherKey(hex, id)).toBe(expected);
      expect(sqlcipherKeyPragma(expected)).toBe(`PRAGMA key = "${expected}"`);
    }
    expect(bytesToHex(k)).toBe(hex);
  });

  it("never treats a non-256-bit passphrase as a raw key", () => {
    for (const id of [DEFAULT_PROFILE_ID, randomProfile()]) {
      expect(text(profileSqlCipherKeyBytes("human passphrase", id))).toBe(profileDbKey("human passphrase", id));
      expect(profileSqlCipherKey("human passphrase", id)).toBe(profileDbKey("human passphrase", id));
    }
    expect(sqlcipherKeyPragma("it's")).toBe("PRAGMA key = 'it''s'");
    expect(() => profileSqlCipherKeyBytes(randomKey(), "../bad")).toThrow("bad profile id");
  });

  it("both native vaults wrap default and derived profile keys", () => {
    const kt = readRepo(`${MOD}/android/src/main/java/expo/modules/gdothardwarekeys/GdotNativeKeyVault.kt`);
    const swift = readRepo(`${MOD}/ios/GdotNativeKeyVault.swift`);
    expect(kt.match(/toSqlCipherRawKey\(/g)).toHaveLength(2);
    expect(swift.match(/toSqlCipherRawKey\(/g)).toHaveLength(2);
  });
});

describe("SqlCipherDatabase with raw keys", () => {
  for (const nativeBridge of [true, false]) {
    for (const custom of [false, true]) {
      it(`opens and reopens without PBKDF2 (bridge=${nativeBridge}, custom=${custom})`, async () => {
        engine.nativeBridge = nativeBridge;
        const id = custom ? randomProfile() : DEFAULT_PROFILE_ID;
        const k = randomKey();
        const db = open(id);
        await db.open(k);
        expect(db.isOpen()).toBe(true);
        await db.close();
        await db.open(bytesToHex(k));
        expect(db.isOpen()).toBe(true);
        await db.close();
        const expected = `x'${profileDbKey(bytesToHex(k), id)}'`;
        expect(engine.applied).toEqual([expected, expected]);
        expect(engine.pbkdf2Runs).toBe(0);
      });
    }
  }

  it("refuses a wrong key and an unkeyed open", async () => {
    const SQLite = await import("expo-sqlite");
    const id = randomProfile();
    const db = open(id);
    await db.open(randomKey());
    await db.close();
    const other = open(id);
    await expect(other.open(randomKey())).rejects.toThrow("file is not a database");
    expect(other.isOpen()).toBe(false);
    const unkeyed = await SQLite.openDatabaseAsync(namesFor(id).dbName);
    await expect(unkeyed.getFirstAsync("SELECT count(*) FROM sqlite_master")).rejects.toThrow("file is not a database");
  });
});
