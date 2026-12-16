/**
 * One-time pre-key batches yield to the event loop between keys (so taps are never starved) and
 * stop quietly when the app locks mid-batch. Every test builds its own identity and stores.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import type { DevicesApi } from "@/lib/api/devices-api";
import type { UploadPreKeysRequest } from "@/lib/api/api-types";
import { ensureSignalInitialized } from "@/lib/crypto/init-signal";
import { LibSignalAdapter } from "@/lib/crypto/libsignal-adapter";
import { PREKEY_YIELD_EVERY, PreKeyManager } from "@/lib/crypto/pre-key-manager";
import { DbLockedError } from "@/lib/db/db-errors";
import {
  MemoryCryptoKeyStore,
  MemoryIdentityStore,
  MemorySessionStore,
} from "@/lib/test/memory-stores";

const yieldSpy = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("@/lib/crypto/yield-to-event-loop", () => ({ yieldToEventLoop: yieldSpy }));

async function setup() {
  await ensureSignalInitialized();
  const identity = new MemoryIdentityStore();
  const cryptoKeys = new MemoryCryptoKeyStore();
  const engine = new LibSignalAdapter(identity, cryptoKeys, new MemorySessionStore());
  const idPair = await engine.generateIdentityKeyPair();
  await cryptoKeys.saveIdentityPrivateKey(idPair.privateKey);
  await identity.saveLocalIdentity({
    userId: crypto.randomUUID(),
    deviceId: crypto.randomUUID(),
    username: `user_${Math.random().toString(36).slice(2, 10)}`,
    registrationId: await engine.generateRegistrationId(),
    identityKeyPublic: idPair.publicKey,
  });
  const uploads: UploadPreKeysRequest[] = [];
  const devicesApi = {
    uploadPreKeys: vi.fn(async (_id: string, body: UploadPreKeysRequest) => {
      uploads.push(body);
    }),
  } as unknown as DevicesApi;
  return { engine, identity, cryptoKeys, devicesApi, uploads };
}

describe("pre-key generation yields to the event loop", () => {
  afterEach(() => yieldSpy.mockClear());

  it("yields every N keys and returns every key in order", async () => {
    const { engine } = await setup();
    const keys = await engine.generatePreKeys(100, 12, { yieldEvery: 5 });
    expect(keys.map((k) => k.keyId)).toEqual(Array.from({ length: 12 }, (_, i) => 100 + i));
    expect(yieldSpy).toHaveBeenCalledTimes(2); // before key #5 and key #10
  });

  it("never yields when not asked to (existing callers are unchanged)", async () => {
    const { engine } = await setup();
    const keys = await engine.generatePreKeys(1, 7);
    expect(keys).toHaveLength(7);
    expect(yieldSpy).not.toHaveBeenCalled();
  });

  it("aborts with the quiet DB_LOCKED cancel as soon as shouldContinue says no", async () => {
    const { engine } = await setup();
    let checks = 0;
    const shouldContinue = vi.fn(() => ++checks < 2); // ok at the first yield, locked at the second
    await expect(
      engine.generatePreKeys(1, 50, { yieldEvery: 5, shouldContinue }),
    ).rejects.toBeInstanceOf(DbLockedError);
    expect(shouldContinue).toHaveBeenCalledTimes(2);
  });
});

describe("PreKeyManager.replenishOneTimePreKeys with yielding", () => {
  afterEach(() => yieldSpy.mockClear());

  it("uploads a full batch of 50 while yielding between keys", async () => {
    const { engine, identity, cryptoKeys, devicesApi, uploads } = await setup();
    const manager = new PreKeyManager(engine, cryptoKeys, identity, devicesApi, () => true);
    await manager.replenishOneTimePreKeys();
    expect(uploads).toHaveLength(1);
    expect(uploads[0]!.oneTimePreKeys).toHaveLength(50);
    expect(yieldSpy).toHaveBeenCalledTimes(Math.floor(49 / PREKEY_YIELD_EVERY));
  });

  it("locking mid-batch uploads nothing and persists no next-key counter", async () => {
    const { engine, identity, cryptoKeys, devicesApi, uploads } = await setup();
    let active = true;
    yieldSpy.mockImplementationOnce(async () => {
      active = false; // the app locks while the first yield is pending
    });
    const startBefore = await cryptoKeys.getNextOtkKeyId();
    const manager = new PreKeyManager(engine, cryptoKeys, identity, devicesApi, () => active);
    await expect(manager.replenishOneTimePreKeys()).rejects.toBeInstanceOf(DbLockedError);
    expect(uploads).toHaveLength(0);
    expect(devicesApi.uploadPreKeys).not.toHaveBeenCalled();
    expect(await cryptoKeys.getNextOtkKeyId()).toBe(startBefore);
  });
});
