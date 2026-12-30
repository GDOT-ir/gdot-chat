import { beforeAll, describe, expect, it, vi } from "vitest";
import * as LibSignal from "@signalapp/libsignal-client";

import { base64ToBytes, bytesToBase64 } from "@/lib/crypto/encoding";
import { ensureSignalInitialized } from "@/lib/crypto/init-signal";
import { LibSignalAdapter } from "@/lib/crypto/libsignal-adapter";
import { prepareDevice, type PreparedDevice } from "@/lib/identity/account-setup";
import { bytesEqual } from "@/lib/identity/bytes";
import { DSK_ALIAS, HardwareKeys } from "@/lib/identity/hardware-keys";
import { MemorySecretStorage, SoftwareKeyBackend } from "@/lib/identity/software-keys";
import { MemoryNativeKeyBackend } from "@/lib/test/hardware-keys-stub";
import { MemoryCryptoKeyStore, MemoryIdentityStore, MemorySessionStore } from "@/lib/test/memory-stores";

import type { GdotLibSignalNativeModule, NativeRegistrationKeyBundle } from "../../../modules/gdot-libsignal/src";
import { NativeLibSignalProvider } from "./native-libsignal-provider";
import { NodeLibSignalProvider } from "./node-libsignal-provider";

beforeAll(async () => {
  await ensureSignalInitialized();
});

/** Simulated native bridge backed by real libsignal; each fixture generates fresh keys. */
function fixture(withBatch: boolean) {
  const node = new NodeLibSignalProvider();
  const calls: string[] = [];
  const pair = (p: { publicKey: Uint8Array; privateKey: Uint8Array }) => ({
    publicKeyBase64: bytesToBase64(p.publicKey),
    privateKeyBase64: bytesToBase64(p.privateKey),
  });
  let timestampSeen = 0;

  async function batch(oneTimeCount: number, kyberCount: number, timestamp: number): Promise<NativeRegistrationKeyBundle> {
    timestampSeen = timestamp;
    const identity = await node.generateIdentityKeyPair();
    const signed = await node.generateEcKeyPair();
    const result: NativeRegistrationKeyBundle = {
      identity: pair(identity),
      registrationId: await node.generateRegistrationId(),
      signedPreKey: {
        keyId: 1,
        ...pair(signed),
        signatureBase64: bytesToBase64(await node.xeddsaSign(identity.privateKey, signed.publicKey)),
      },
      oneTimePreKeys: [],
      kyberPreKeys: [],
    };
    for (let i = 0; i < oneTimeCount; i++) {
      result.oneTimePreKeys.push({ keyId: i + 1, ...pair(await node.generateEcKeyPair()) });
    }
    for (let i = 0; i < kyberCount; i++) {
      const k = await node.createKyberPreKeyRecord(i + 1, timestamp, identity.privateKey);
      result.kyberPreKeys.push({
        keyId: k.keyId,
        isLastResort: i === 0,
        recordBase64: bytesToBase64(k.record),
        publicKeyBase64: bytesToBase64(k.publicKey),
        signatureBase64: bytesToBase64(k.signature),
      });
    }
    return result;
  }

  const bridge: Record<string, unknown> = {
    isAvailable: () => true,
    generateIdentityKeyPair: async () => pair(await node.generateIdentityKeyPair()),
    generateRegistrationId: () => node.generateRegistrationId(),
    generateEcKeyPair: async () => pair(await node.generateEcKeyPair()),
    xeddsaSign: async (priv: string, msg: string) =>
      bytesToBase64(await node.xeddsaSign(base64ToBytes(priv), base64ToBytes(msg))),
    xeddsaVerify: (pub: string, msg: string, sig: string) =>
      node.xeddsaVerify(base64ToBytes(pub), base64ToBytes(msg), base64ToBytes(sig)),
    createKyberPreKeyRecord: async (id: number, ts: number, priv: string) => {
      const k = await node.createKyberPreKeyRecord(id, ts, base64ToBytes(priv));
      return {
        recordBase64: bytesToBase64(k.record),
        publicKeyBase64: bytesToBase64(k.publicKey),
        signatureBase64: bytesToBase64(k.signature),
      };
    },
  };
  if (withBatch) bridge.generateRegistrationKeyBundle = batch;

  const counted = new Proxy(bridge, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        calls.push(String(prop));
        return (value as (...a: unknown[]) => unknown)(...args);
      };
    },
  });
  const provider = new NativeLibSignalProvider(counted as unknown as GdotLibSignalNativeModule);
  const engine = new LibSignalAdapter(new MemoryIdentityStore(), new MemoryCryptoKeyStore(), new MemorySessionStore(), { provider });
  const hardwareKeys = new HardwareKeys({
    native: new MemoryNativeKeyBackend("SE"),
    software: new SoftwareKeyBackend(new MemorySecretStorage()),
  });
  return { node, bridge, calls, provider, engine, hardwareKeys, timestamp: () => timestampSeen };
}

async function expectValidBundle(device: PreparedDevice, node: NodeLibSignalProvider, otkCount = 50) {
  expect(device.identity.publicKey).toHaveLength(33);
  expect(device.identity.publicKey[0]).toBe(0x05);
  expect(device.identity.privateKey).toHaveLength(32);
  expect(device.registrationId).toBeGreaterThanOrEqual(1);
  expect(device.registrationId).toBeLessThanOrEqual(16380);

  expect(device.signedPreKey.keyId).toBe(1);
  expect(await node.xeddsaVerify(device.identity.publicKey, device.signedPreKey.publicKey, device.signedPreKey.signature)).toBe(true);

  expect(device.oneTimePreKeys.map((k) => k.keyId)).toEqual(Array.from({ length: otkCount }, (_, i) => i + 1));
  for (const k of device.oneTimePreKeys) {
    expect(k.publicKey).toHaveLength(33);
    expect(k.publicKey[0]).toBe(0x05);
    expect(k.privateKey).toHaveLength(32);
  }

  expect(device.kyberPreKeys.map((k) => k.keyId)).toEqual(Array.from({ length: 11 }, (_, i) => i + 1));
  expect(device.kyberPreKeys.map((k) => k.isLastResort)).toEqual([true, ...Array(10).fill(false)]);
  for (const k of device.kyberPreKeys) {
    // libsignal Kyber-1024 public keys: one type byte + 1568 bytes.
    expect(k.publicKey).toHaveLength(1569);
    const record = LibSignal.KyberPreKeyRecord.deserialize(Buffer.from(k.record));
    expect(record.id()).toBe(k.keyId);
    expect(bytesEqual(new Uint8Array(record.publicKey().serialize()), k.publicKey)).toBe(true);
    expect(await node.xeddsaVerify(device.identity.publicKey, k.publicKey, k.signature)).toBe(true);
  }

  const publicKeys = [
    device.identity.publicKey,
    device.signedPreKey.publicKey,
    ...device.oneTimePreKeys.map((k) => k.publicKey),
    ...device.kyberPreKeys.map((k) => k.publicKey),
  ].map(bytesToBase64);
  expect(new Set(publicKeys).size).toBe(publicKeys.length);

  expect(device.bundle.oneTimePreKeys.map((k) => k.publicKeyBase64)).toEqual(
    device.oneTimePreKeys.map((k) => bytesToBase64(k.publicKey)),
  );
  expect(device.bundle.kyberPreKeys?.map((k) => k.signatureBase64)).toEqual(
    device.kyberPreKeys.map((k) => bytesToBase64(k.signature)),
  );
  expect(device.dsk.level).toBe("SE");
}

describe("native registration key batch", () => {
  it("generates the complete, correctly signed registration bundle in one native call", async () => {
    const f = fixture(true);
    const device = await prepareDevice({ engine: f.engine, hardwareKeys: f.hardwareKeys });
    expect(f.calls).toEqual(["generateRegistrationKeyBundle"]);
    expect(f.timestamp()).toBeGreaterThan(0);
    await expectValidBundle(device, f.node);
  });

  it("supports a custom one-time prekey count", async () => {
    const f = fixture(true);
    const count = 2 + Math.floor(Math.random() * 5);
    const device = await prepareDevice({ engine: f.engine, hardwareKeys: f.hardwareKeys, otkCount: count });
    expect(f.calls).toEqual(["generateRegistrationKeyBundle"]);
    await expectValidBundle(device, f.node, count);
  });

  it("falls back to the existing per-key methods when the native batch is absent", async () => {
    const f = fixture(false);
    const device = await prepareDevice({ engine: f.engine, hardwareKeys: f.hardwareKeys });
    expect(f.calls).not.toContain("generateRegistrationKeyBundle");
    expect(f.calls.filter((c) => c === "generateIdentityKeyPair")).toHaveLength(1);
    expect(f.calls.filter((c) => c === "createKyberPreKeyRecord")).toHaveLength(11);
    await expectValidBundle(device, f.node);
  });

  it("produces the same bundle on the Node provider", async () => {
    const f = fixture(false);
    const engine = new LibSignalAdapter(new MemoryIdentityStore(), new MemoryCryptoKeyStore(), new MemorySessionStore(), {
      provider: f.node,
    });
    const device = await prepareDevice({ engine, hardwareKeys: f.hardwareKeys });
    await expectValidBundle(device, f.node);
  });

  it("propagates a native batch failure without regenerating keys and removes the hardware key", async () => {
    const f = fixture(true);
    const failure = new Error("native failure " + crypto.randomUUID());
    f.bridge.generateRegistrationKeyBundle = vi.fn(async () => {
      throw failure;
    });
    await expect(prepareDevice({ engine: f.engine, hardwareKeys: f.hardwareKeys })).rejects.toBe(failure);
    expect(f.calls).toEqual(["generateRegistrationKeyBundle"]);
    expect(await f.hardwareKeys.ownerOf(DSK_ALIAS)).toBeNull();
  });

  it("rejects an incomplete native bundle", async () => {
    const f = fixture(true);
    const original = f.bridge.generateRegistrationKeyBundle as (
      a: number,
      b: number,
      c: number,
    ) => Promise<NativeRegistrationKeyBundle>;
    f.bridge.generateRegistrationKeyBundle = async (a: number, b: number, c: number) => {
      const result = await original(a, b, c);
      result.oneTimePreKeys.pop();
      return result;
    };
    await expect(prepareDevice({ engine: f.engine, hardwareKeys: f.hardwareKeys })).rejects.toThrow(
      "Native registration key bundle is incomplete",
    );
    expect(await f.hardwareKeys.ownerOf(DSK_ALIAS)).toBeNull();
  });
});
