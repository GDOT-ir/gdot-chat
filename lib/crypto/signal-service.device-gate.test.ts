/**
 * Step 9: SignalService with the verified-device gate. A fake engine records what would be
 * encrypted; the gate is a stub. Each test builds its own ids, keys and stores.
 */
import { randomUUID } from "node:crypto";

import { randomBytes } from "@noble/hashes/utils";
import { describe, expect, it, vi } from "vitest";

import type { PreKeyBundleDto } from "@/lib/api/api-types";
import { bytesToBase64 } from "@/lib/crypto/encoding";
import { protocolAddressId, sessionStoreKey } from "@/lib/crypto/signal-address";
import { SignalService, type DeviceGate } from "@/lib/crypto/signal-service";
import { UnverifiedDeviceError } from "@/lib/identity/peer-directory";
import { classifyDecryptError } from "@/lib/session/inbound/classify-decrypt-error";
import { MemoryIdentityStore, MemorySessionStore } from "@/lib/test/memory-stores";

const key = () => new Uint8Array([0x05, ...randomBytes(32)]);

function setup(gate: DeviceGate, bundleKey: Uint8Array) {
  const sessions = new Set<string>();
  const identityStore = new MemoryIdentityStore();
  const sessionStore = new MemorySessionStore();
  const encrypted: string[] = [];
  let onDecrypt: ((addr: string) => Promise<void>) | null = null;
  const engine = {
    hasSession: async (a: string) => sessions.has(a),
    ensureSession: async (a: string) => void sessions.add(a),
    encrypt: async (a: string) => {
      encrypted.push(a);
      return { messageType: 2 as const, ciphertext: new Uint8Array([1, 2, 3]) };
    },
    decrypt: async (a: string) => {
      await onDecrypt?.(a);
      return "plain";
    },
  };
  const bundles = vi.fn(async (userId: string, deviceId: string): Promise<PreKeyBundleDto> => ({
    userId,
    deviceId,
    registrationId: 1,
    identityKeyPublicBase64: bytesToBase64(bundleKey),
    signedPreKey: { keyId: 1, publicKeyBase64: "", signatureBase64: "" },
    oneTimePreKey: null,
  }));
  const svc = new SignalService(engine as never, identityStore, { getPreKeyBundle: bundles } as never, {} as never, sessionStore);
  svc.setDeviceGate(gate);
  return { svc, sessions, identityStore, sessionStore, encrypted, bundles, setOnDecrypt: (f: typeof onDecrypt) => (onDecrypt = f) };
}

function gateFor(map: Map<string, Uint8Array>): DeviceGate {
  return {
    requireSendable: async (u, d) => {
      const k = map.get(`${u}:${d}`);
      if (!k) throw new UnverifiedDeviceError(u, d, "not_active");
      return k;
    },
    verifySender: async (u, d) => {
      const k = map.get(`${u}:${d}`);
      return k ? { ok: true, identityKey: k } : { ok: false, reason: "unknown_device" };
    },
  };
}

describe("SignalService device gate (step 9)", () => {
  it("never fetches a bundle or encrypts for a device the verified list does not allow", async () => {
    const t = setup(gateFor(new Map()), key());
    await expect(t.svc.encryptOutgoing(randomUUID(), randomUUID(), "hi")).rejects.toBeInstanceOf(UnverifiedDeviceError);
    expect(t.bundles).not.toHaveBeenCalled();
    expect(t.encrypted).toEqual([]);
  });

  it("refuses a bundle whose identity key is not the one the signed list binds to the device", async () => {
    const u = randomUUID();
    const d = randomUUID();
    const t = setup(gateFor(new Map([[`${u}:${d}`, key()]])), key());
    await expect(t.svc.encryptOutgoing(u, d, "hi")).rejects.toMatchObject({ name: "UnverifiedDeviceError", reason: "identity_key_mismatch" });
    expect(t.sessions.size).toBe(0);
    expect(t.encrypted).toEqual([]);
  });

  it("opens the session and encrypts when bundle key == list key; stored identity is the verified key", async () => {
    const u = randomUUID();
    const d = randomUUID();
    const k = key();
    const t = setup(gateFor(new Map([[`${u}:${d}`, k]])), k);
    const out = await t.svc.encryptOutgoing(u, d, "hi");
    expect(out).toMatchObject({ recipientUserId: u, recipientDeviceId: d, messageType: 2 });
    expect(t.encrypted).toEqual([protocolAddressId(u, d)]);
    const stored = (await t.identityStore.getRemoteIdentity(protocolAddressId(u, d)))!;
    expect(stored.identityKeyPublic).toEqual(k);
    expect(stored.keyChanged).toBe(false);
  });

  it("a key change announced by the signed list replaces the old session silently (no 'safety number changed' block)", async () => {
    const u = randomUUID();
    const d = randomUUID();
    const oldKey = key();
    const newKey = key();
    const t = setup(gateFor(new Map([[`${u}:${d}`, newKey]])), newKey);
    const addr = protocolAddressId(u, d);
    await t.identityStore.saveRemoteIdentity({ peerUserId: addr, peerDeviceId: d, identityKeyPublic: oldKey, safetyNumber: "", verified: false, keyChanged: true, lastSeenKeyFingerprint: "" });
    t.sessions.add(addr);
    await t.sessionStore.save(sessionStoreKey(u, d), { peerDeviceId: sessionStoreKey(u, d), serialized: new Uint8Array([9]) });
    // The engine would drop the session when the store's session record is deleted.
    t.sessions.delete(addr);
    await t.svc.encryptOutgoing(u, d, "hi");
    expect(await t.sessionStore.get(sessionStoreKey(u, d))).toBeNull();
    const stored = (await t.identityStore.getRemoteIdentity(addr))!;
    expect(stored.identityKeyPublic).toEqual(newKey);
    expect(stored.keyChanged).toBe(false);
    expect(t.bundles).toHaveBeenCalledTimes(1);
  });

  it("inbound: unknown device → permanent drop; list unavailable → transient; ok → decrypts", async () => {
    const u = randomUUID();
    const d = randomUUID();
    const k = key();
    const t = setup(gateFor(new Map([[`${u}:${d}`, k]])), k);
    expect(await t.svc.decryptIncoming(u, d, 3, new Uint8Array([1]))).toBe("plain");
    const unknown = await t.svc.decryptIncoming(u, randomUUID(), 3, new Uint8Array([1])).catch((e) => e);
    expect(unknown).toMatchObject({ name: "UnverifiedSenderError", transient: false, reason: "unknown_device" });
    expect(classifyDecryptError(unknown, { keyChanged: true })).toBe("permanent");

    const t2 = setup({ requireSendable: async () => k, verifySender: async () => ({ ok: false, reason: "unavailable" }) }, k);
    const later = await t2.svc.decryptIncoming(u, d, 3, new Uint8Array([1])).catch((e) => e);
    expect(later).toMatchObject({ name: "UnverifiedSenderError", transient: true });
    expect(classifyDecryptError(later)).toBe("transient");
  });

  it("inbound: a PreKey message carrying another identity key for a listed device is refused and the store restored", async () => {
    const u = randomUUID();
    const d = randomUUID();
    const k = key();
    const t = setup(gateFor(new Map([[`${u}:${d}`, k]])), k);
    const addr = protocolAddressId(u, d);
    t.setOnDecrypt(async () => {
      // What libsignal's saveIdentity does when the sender presents a different key.
      const cur = (await t.identityStore.getRemoteIdentity(addr))!;
      await t.identityStore.saveRemoteIdentity({ ...cur, identityKeyPublic: key(), keyChanged: true });
    });
    await expect(t.svc.decryptIncoming(u, d, 3, new Uint8Array([1]))).rejects.toMatchObject({ reason: "identity_key_mismatch", transient: false });
    const stored = (await t.identityStore.getRemoteIdentity(addr))!;
    expect(stored.identityKeyPublic).toEqual(k);
    expect(stored.keyChanged).toBe(false);
  });
});
