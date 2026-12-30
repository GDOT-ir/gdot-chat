import { execFileSync } from "node:child_process";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { DevicesApi } from "@/lib/api/devices-api";
import type { UploadPreKeysRequest } from "@/lib/api/api-types";
import { CryptoKeyStore } from "@/lib/db/crypto-key-store";
import { DbLockedError } from "@/lib/db/db-errors";
import { MigrationRunner } from "@/lib/db/migration-runner";
import { HardwareWrappedCryptoKeyStore, type IdentityKeyProtector } from "@/lib/identity/identity-key-protector";
import { MemoryIdentityStore, MemorySessionStore } from "@/lib/test/memory-stores";
import { SqliteCliDatabase } from "@/lib/test/sqlite-cli-database";

import {
  clearFreshRegistrationPreKeys,
  getFreshRegistrationPreKeys,
  markFreshRegistrationPreKeys,
} from "./fresh-registration-prekeys";
import { ensureSignalInitialized } from "./init-signal";
import { LibSignalAdapter } from "./libsignal-adapter";
import { PreKeyManager } from "./pre-key-manager";
import { SignalService } from "./signal-service";

const hasSqlite = (() => {
  try {
    execFileSync("sqlite3", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();
const rand = (n: number) => globalThis.crypto.getRandomValues(new Uint8Array(n));

beforeAll(async () => {
  await ensureSignalInitialized();
});

describe.skipIf(!hasSqlite)("startup prekey replenishment", () => {
  let db: SqliteCliDatabase;
  let store: CryptoKeyStore;
  let wrapped: HardwareWrappedCryptoKeyStore;
  let identity: MemoryIdentityStore;
  let manager: PreKeyManager;
  let service: SignalService;
  let deviceId: string;
  let uploads: UploadPreKeysRequest[];

  beforeEach(async () => {
    db = new SqliteCliDatabase();
    await db.open();
    await new MigrationRunner().runMigrations(db);
    store = new CryptoKeyStore(db);

    deviceId = crypto.randomUUID();
    identity = new MemoryIdentityStore();
    uploads = [];
    const api = {
      uploadPreKeys: vi.fn(async (_device: string, body: UploadPreKeysRequest) => {
        uploads.push(body);
      }),
    } as unknown as DevicesApi;
    const sessions = new MemorySessionStore();
    const engine = new LibSignalAdapter(identity, store, sessions);
    const id = await engine.generateIdentityKeyPair();
    const registrationId = await engine.generateRegistrationId();
    const userId = crypto.randomUUID();
    await identity.saveLocalIdentity({
      userId,
      deviceId,
      username: "prekeys_" + crypto.randomUUID().slice(0, 8),
      registrationId,
      identityKeyPublic: id.publicKey,
    });
    await db.run(
      "INSERT INTO local_identity (id, user_id, device_id, username, registration_id, identity_key_public, created_at) VALUES (1, ?, ?, ?, ?, ?, ?)",
      [userId, deviceId, "fixture", registrationId, id.publicKey, Date.now()],
    );
    await store.saveIdentityPrivateKey(id.privateKey);
    await store.saveInitialPreKeys({
      signedPreKey: await engine.generateSignedPreKey(id, 1),
      oneTimePreKeys: Array.from({ length: 50 }, (_, i) => ({
        keyId: i + 1,
        publicKey: rand(33),
        privateKey: rand(32),
      })),
      nextOtkKeyId: 51,
      kyberPreKeys: Array.from({ length: 11 }, (_, i) => ({
        keyId: i + 1,
        isLastResort: i === 0,
        record: rand(96),
        publicKey: rand(64),
        signature: rand(64),
      })),
      nextKyberPreKeyId: 12,
    });
    const protector = {
      isProtected: () => true,
      reveal: async (value: Uint8Array) => new Uint8Array(value),
      protect: async (value: Uint8Array) => new Uint8Array(value),
    } as unknown as IdentityKeyProtector;
    wrapped = new HardwareWrappedCryptoKeyStore(store, protector);
    manager = new PreKeyManager(engine, wrapped, identity, api);
    service = new SignalService(engine, identity, api, manager, sessions);
    markFreshRegistrationPreKeys(deviceId);
  });

  afterEach(async () => {
    clearFreshRegistrationPreKeys(deviceId);
    wrapped?.forgetCachedIdentityKey();
    await db.close();
    vi.restoreAllMocks();
  });

  it("skips the redundant first startup upload when registration keys are fresh", async () => {
    expect(await wrapped.getPreKeyInventory()).toEqual({
      signed: 1,
      oneTime: 50,
      kyberOneTime: 10,
      kyberLastResort: 1,
    });
    const replenish = vi.spyOn(manager, "replenishOneTimePreKeys");
    await Promise.all([service.replenishLocalPreKeysOnStartup(), service.replenishLocalPreKeysOnStartup()]);
    expect(replenish).not.toHaveBeenCalled();
    expect(uploads).toHaveLength(0);
    expect(await store.getNextOtkKeyId()).toBe(51);
    expect(getFreshRegistrationPreKeys(deviceId)).toBeUndefined();
  });

  it.each([
    ["one-time prekeys", async () => {
      for (let id = 1; id <= 41; id++) await store.removeOneTimePreKey(id);
    }],
    ["Kyber prekeys", async () => {
      for (let id = 2; id <= 7; id++) await store.markKyberPreKeyUsed(id);
    }],
    ["last-resort Kyber prekey", async () => {
      await db.run("DELETE FROM crypto_kyber_prekeys WHERE is_last_resort = 1");
    }],
    ["signed prekey", async () => {
      await db.run("DELETE FROM crypto_prekeys WHERE key_type = 'signed'");
    }],
  ])("replenishes at startup when local %s are low or missing", async (_name, consume) => {
    await consume();
    await service.replenishLocalPreKeysOnStartup();
    expect(uploads).toHaveLength(1);
    expect(uploads[0]!.oneTimePreKeys).toHaveLength(50);
    expect(uploads[0]!.oneTimePreKeys[0]!.keyId).toBe(51);
    expect(uploads[0]!.oneTimeKyberPreKeys).toHaveLength(20);
    expect(uploads[0]!.lastResortKyberPreKey).toBeDefined();
  });

  it("still skips at the remaining-count threshold", async () => {
    for (let id = 1; id <= 40; id++) await store.removeOneTimePreKey(id);
    for (let id = 2; id <= 6; id++) await store.markKyberPreKeyUsed(id);
    expect(await store.getPreKeyInventory()).toMatchObject({ oneTime: 10, kyberOneTime: 5 });
    await service.replenishLocalPreKeysOnStartup();
    expect(uploads).toHaveLength(0);
  });

  it("replenishes when the server signals low prekeys even if local counts are high", async () => {
    await service.replenishLocalPreKeysOnStartup();
    expect(uploads).toHaveLength(0);
    await service.handlePreKeysLow();
    expect(uploads).toHaveLength(1);
    expect(uploads[0]!.oneTimePreKeys).toHaveLength(50);
  });

  it("does not skip startup if a server low signal arrives during the inventory check", async () => {
    const original = store.getPreKeyInventory.bind(store);
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let entered!: () => void;
    const started = new Promise<void>((r) => {
      entered = r;
    });
    vi.spyOn(store, "getPreKeyInventory").mockImplementationOnce(async () => {
      entered();
      await gate;
      return original();
    });
    const startup = service.replenishLocalPreKeysOnStartup();
    await started;
    // Mark the server notification by delivering it; the notification itself also replenishes.
    const notification = service.handlePreKeysLow();
    await notification;
    release();
    await startup;
    expect(uploads.length).toBeGreaterThanOrEqual(1);
    expect(getFreshRegistrationPreKeys(deviceId)).toBeUndefined();
  });

  it("retains the first-startup check if the database locks, then skips after unlock", async () => {
    vi.spyOn(store, "getPreKeyInventory").mockRejectedValueOnce(new DbLockedError());
    await service.replenishLocalPreKeysOnStartup();
    expect(uploads).toHaveLength(0);
    expect(getFreshRegistrationPreKeys(deviceId)).toBeDefined();
    await service.replenishLocalPreKeysOnStartup();
    expect(uploads).toHaveLength(0);
    expect(getFreshRegistrationPreKeys(deviceId)).toBeUndefined();
  });

  it("retries a failed replenishment before finishing startup", async () => {
    for (let id = 1; id <= 50; id++) await store.removeOneTimePreKey(id);
    const original = manager.replenishOneTimePreKeys.bind(manager);
    vi.stubGlobal("__DEV__", true);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const replenish = vi
      .spyOn(manager, "replenishOneTimePreKeys")
      .mockRejectedValueOnce(new Error("temporary upload failure"))
      .mockImplementation(original);
    await service.replenishLocalPreKeysOnStartup();
    expect(replenish).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(uploads).toHaveLength(1);
    vi.unstubAllGlobals();
  });

  it("keeps replenishing on later startups and for devices that did not just register", async () => {
    await service.replenishLocalPreKeysOnStartup();
    await service.replenishLocalPreKeysOnStartup();
    expect(uploads).toHaveLength(1);

    const otherDevice = crypto.randomUUID();
    markFreshRegistrationPreKeys(otherDevice);
    try {
      await service.replenishLocalPreKeysOnStartup();
      expect(uploads).toHaveLength(2);
      expect(getFreshRegistrationPreKeys(otherDevice)).toBeDefined();
    } finally {
      clearFreshRegistrationPreKeys(otherDevice);
    }
  });
});
