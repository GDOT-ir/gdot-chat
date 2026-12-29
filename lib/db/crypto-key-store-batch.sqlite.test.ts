/** Initial prekeys are written in one SQLite transaction. Each test owns a fresh database. */
import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { persistDevicePreKeys, type PreparedDevice } from "@/lib/identity/account-setup";
import { HardwareWrappedCryptoKeyStore, type IdentityKeyProtector } from "@/lib/identity/identity-key-protector";
import { createMemoryPhone } from "@/lib/test/memory-phone";
import { SqliteCliDatabase } from "@/lib/test/sqlite-cli-database";

import { CryptoKeyStore, type InitialPreKeyBatch, type StoredKyberPreKey } from "./crypto-key-store";
import type { IDatabase } from "./database-types";
import { MigrationRunner } from "./migration-runner";

const hasSqlite = (() => { try { execFileSync("sqlite3", ["--version"], { stdio: "ignore" }); return true; } catch { return false; } })();
const rand = (n: number) => globalThis.crypto.getRandomValues(new Uint8Array(n));

function batch(otks = 50): InitialPreKeyBatch {
  return {
    signedPreKey: { keyId: 1, publicKey: rand(33), privateKey: rand(32), signature: rand(64) },
    oneTimePreKeys: Array.from({ length: otks }, (_, i) => ({ keyId: i + 1, publicKey: rand(33), privateKey: rand(32) })),
    nextOtkKeyId: otks + 1,
    kyberPreKeys: Array.from({ length: 11 }, (_, i): StoredKyberPreKey => ({
      keyId: i + 1, isLastResort: i === 0, record: rand(96), publicKey: rand(64), signature: rand(64),
    })),
    nextKyberPreKeyId: 12,
  };
}

function spy(inner: IDatabase) {
  const stats = { transactions: 0, inside: 0, outside: 0 };
  let depth = 0;
  const db: IDatabase = {
    open: (p) => inner.open(p),
    close: () => inner.close(),
    isOpen: () => inner.isOpen(),
    deleteDatabase: () => inner.deleteDatabase(),
    getFirst: (s, p) => inner.getFirst(s, p),
    getAll: (s, p) => inner.getAll(s, p),
    run: (s, p) => {
      if (depth > 0) stats.inside++;
      else stats.outside++;
      return inner.run(s, p);
    },
    withTransaction: async (fn) => {
      stats.transactions++;
      depth++;
      try { return await inner.withTransaction(fn); } finally { depth--; }
    },
  };
  return { db, stats };
}

describe.skipIf(!hasSqlite)("batched initial prekeys", () => {
  let raw: SqliteCliDatabase;
  beforeEach(async () => {
    raw = new SqliteCliDatabase();
    await raw.open();
    await new MigrationRunner().runMigrations(raw);
  });
  afterEach(async () => { await raw.close(); });

  it("writes all 61 prekeys through the hardware wrapper in one transaction", async () => {
    const { db, stats } = spy(raw);
    const store = new HardwareWrappedCryptoKeyStore(new CryptoKeyStore(db), {} as IdentityKeyProtector);
    const b = batch();
    await persistDevicePreKeys(store, b as unknown as PreparedDevice);
    expect(stats).toEqual({ transactions: 1, inside: 5, outside: 0 });

    const plain = new CryptoKeyStore(raw);
    expect(await plain.listOneTimePreKeys()).toHaveLength(50);
    expect(await plain.listKyberPreKeys()).toHaveLength(11);
    expect(Uint8Array.from((await plain.getOneTimePreKey(50))!.privateKey)).toEqual(b.oneTimePreKeys[49]!.privateKey);
    expect(Uint8Array.from((await plain.getKyberPreKey(11))!.record)).toEqual(b.kyberPreKeys[10]!.record);
    expect((await plain.getKyberPreKey(1))!.isLastResort).toBe(true);
    expect(await plain.getSignedPreKey(1)).not.toBeNull();
    expect(await plain.getNextOtkKeyId()).toBe(51);
    expect(await plain.getNextKyberPreKeyId()).toBe(12);
  });

  it("chunks very large batches", async () => {
    const store = new CryptoKeyStore(raw);
    await store.saveInitialPreKeys(batch(250));
    expect(await store.listOneTimePreKeys()).toHaveLength(250);
  });

  it("rolls everything back when a later insert fails", async () => {
    const store = new CryptoKeyStore(raw);
    const b = batch();
    b.kyberPreKeys[5] = { ...b.kyberPreKeys[5]!, record: null as unknown as Uint8Array };
    await expect(store.saveInitialPreKeys(b)).rejects.toThrow();
    expect(await store.listOneTimePreKeys()).toHaveLength(0);
    expect(await store.listSignedPreKeys()).toHaveLength(0);
    expect(await store.getNextOtkKeyId()).toBe(1);
  });
});

it("falls back to individual writes on stores without batching", async () => {
  const store = createMemoryPhone().stores.cryptoKeyStore;
  const b = batch(3);
  await persistDevicePreKeys(store, b as unknown as PreparedDevice);
  expect(await store.getOneTimePreKey(3)).not.toBeNull();
  expect(await store.getNextOtkKeyId()).toBe(4);
});
