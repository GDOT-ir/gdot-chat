import { describe, expect, it } from "vitest";

import { ensureSignalInitialized } from "@/lib/crypto/init-signal";
import { LibSignalAdapter } from "@/lib/crypto/libsignal-adapter";
import { bytesToBase64 } from "@/lib/crypto/encoding";
import type { PreKeyBundleDto } from "@/lib/api/api-types";
import {
  MemoryCryptoKeyStore,
  MemoryIdentityStore,
  MemorySessionStore,
} from "@/lib/test/memory-stores";
import { protocolAddressId } from "@/lib/crypto/signal-address";

async function buildUser(label: string) {
  const identity = new MemoryIdentityStore();
  const cryptoKeys = new MemoryCryptoKeyStore();
  const sessions = new MemorySessionStore();
  const engine = new LibSignalAdapter(identity, cryptoKeys, sessions);
  await ensureSignalInitialized();
  const idPair = await engine.generateIdentityKeyPair();
  const registrationId = await engine.generateRegistrationId();
  const userId = crypto.randomUUID();
  const deviceId = crypto.randomUUID();
  await cryptoKeys.saveIdentityPrivateKey(idPair.privateKey);
  await identity.saveLocalIdentity({
    userId,
    deviceId,
    username: `${label}_${Math.random().toString(36).slice(2, 8)}`,
    registrationId,
    identityKeyPublic: idPair.publicKey,
  });
  const spk = await engine.generateSignedPreKey(idPair, 1);
  await cryptoKeys.saveSignedPreKey(spk);
  const otks = await engine.generatePreKeys(1, 5);
  await cryptoKeys.saveOneTimePreKeys(otks);
  const kyber = await engine.generateKyberPreKey(idPair, 1);
  await cryptoKeys.saveKyberPreKey({
    keyId: kyber.keyId,
    isLastResort: true,
    record: kyber.record,
    publicKey: kyber.publicKey,
    signature: kyber.signature,
  });
  return { identity, cryptoKeys, sessions, engine, userId, deviceId, idPair, registrationId, spk, otks, kyber };
}

describe("Signal encrypt/decrypt round-trip (E2E)", () => {
  it("alice encrypts to bob bundle; bob decrypts original plaintext", async () => {
    const alice = await buildUser("alice");
    const bob = await buildUser("bob");

    const otk = bob.otks[0]!;
    const bundle: PreKeyBundleDto = {
      userId: bob.userId,
      identityKeyPublicBase64: bytesToBase64(bob.idPair.publicKey),
      registrationId: bob.registrationId,
      deviceId: bob.deviceId,
      signedPreKey: {
        keyId: bob.spk.keyId,
        publicKeyBase64: bytesToBase64(bob.spk.publicKey),
        signatureBase64: bytesToBase64(bob.spk.signature),
      },
      oneTimePreKey: {
        keyId: otk.keyId,
        publicKeyBase64: bytesToBase64(otk.publicKey),
      },
      kyberPreKey: {
        keyId: bob.kyber.keyId,
        publicKeyBase64: bytesToBase64(bob.kyber.publicKey),
        signatureBase64: bytesToBase64(bob.kyber.signature),
      },
    };

    // Recipient must still have the OTK private key until SessionCipher consumes it.
    const bobAddr = protocolAddressId(bob.userId, bob.deviceId);
    const aliceAddr = protocolAddressId(alice.userId, alice.deviceId);
    await alice.engine.ensureSession(bobAddr, bundle);
    const plaintext = `hello-${crypto.randomUUID()}`;
    const encrypted = await alice.engine.encrypt(bobAddr, plaintext);
    expect(encrypted.ciphertext.length).toBeGreaterThan(0);
    // Encoding fix: ciphertext must not be UTF-8-expanded relative to a latin1 body.
    // (If TextEncoder were used on binary string, length would often be > original.)
    expect(encrypted.messageType === 2 || encrypted.messageType === 3).toBe(true);

    const decrypted = await bob.engine.decrypt(
      aliceAddr,
      encrypted.ciphertext,
      encrypted.messageType,
    );
    expect(decrypted).toBe(plaintext);
  });
  it("after a reply, follow-up messages are WhisperMessage type 2 (never libsignal's raw 1)", async () => {
    const alice = await buildUser("alice");
    const bob = await buildUser("bob");
    const otk = bob.otks[0]!;
    const bundle: PreKeyBundleDto = {
      userId: bob.userId,
      identityKeyPublicBase64: bytesToBase64(bob.idPair.publicKey),
      registrationId: bob.registrationId,
      deviceId: bob.deviceId,
      signedPreKey: {
        keyId: bob.spk.keyId,
        publicKeyBase64: bytesToBase64(bob.spk.publicKey),
        signatureBase64: bytesToBase64(bob.spk.signature),
      },
      oneTimePreKey: { keyId: otk.keyId, publicKeyBase64: bytesToBase64(otk.publicKey) },
      kyberPreKey: {
        keyId: bob.kyber.keyId,
        publicKeyBase64: bytesToBase64(bob.kyber.publicKey),
        signatureBase64: bytesToBase64(bob.kyber.signature),
      },
    };
    const bobAddr = protocolAddressId(bob.userId, bob.deviceId);
    const aliceAddr = protocolAddressId(alice.userId, alice.deviceId);
    await alice.engine.ensureSession(bobAddr, bundle);

    const first = await alice.engine.encrypt(bobAddr, "m1");
    expect(first.messageType).toBe(3);
    expect(await bob.engine.decrypt(aliceAddr, first.ciphertext, first.messageType)).toBe("m1");

    const reply = await bob.engine.encrypt(aliceAddr, "r1");
    expect(reply.messageType).toBe(2);
    expect(await alice.engine.decrypt(bobAddr, reply.ciphertext, reply.messageType)).toBe("r1");

    const next = await alice.engine.encrypt(bobAddr, "m2");
    expect(next.messageType).toBe(2);
    expect(await bob.engine.decrypt(aliceAddr, next.ciphertext, next.messageType)).toBe("m2");
  });
  /**
   * Was a known failure (`it.fails`): the bundled libsignal-protocol-typescript kept the state
   * mutations of FAILED trial decrypts. Fixed by
   * patches/@privacyresearch+libsignal-protocol-typescript+0.0.16.patch; more scenarios live in
   * signal-session-crossing.test.ts.
   */
  it("simultaneous initiation + crossing messages keeps working", async () => {
    const alice = await buildUser("alice");
    const bob = await buildUser("bob");
    const bundleOf = (u: Awaited<ReturnType<typeof buildUser>>): PreKeyBundleDto => ({
      userId: u.userId,
      identityKeyPublicBase64: bytesToBase64(u.idPair.publicKey),
      registrationId: u.registrationId,
      deviceId: u.deviceId,
      signedPreKey: {
        keyId: u.spk.keyId,
        publicKeyBase64: bytesToBase64(u.spk.publicKey),
        signatureBase64: bytesToBase64(u.spk.signature),
      },
      oneTimePreKey: { keyId: u.otks[0]!.keyId, publicKeyBase64: bytesToBase64(u.otks[0]!.publicKey) },
      kyberPreKey: {
        keyId: u.kyber.keyId,
        publicKeyBase64: bytesToBase64(u.kyber.publicKey),
        signatureBase64: bytesToBase64(u.kyber.signature),
      },
    });
    const bobAddr = protocolAddressId(bob.userId, bob.deviceId);
    const aliceAddr = protocolAddressId(alice.userId, alice.deviceId);
    await alice.engine.ensureSession(bobAddr, bundleOf(bob));
    const a1 = await alice.engine.encrypt(bobAddr, "a1");
    await bob.engine.ensureSession(aliceAddr, bundleOf(alice));
    const b1 = await bob.engine.encrypt(aliceAddr, "b1");
    await alice.engine.decrypt(bobAddr, b1.ciphertext, b1.messageType);
    await bob.engine.decrypt(aliceAddr, a1.ciphertext, a1.messageType);
    const a2 = await alice.engine.encrypt(bobAddr, "a2");
    const b2 = await bob.engine.encrypt(aliceAddr, "b2");
    expect(await alice.engine.decrypt(bobAddr, b2.ciphertext, b2.messageType)).toBe("b2");
    expect(await bob.engine.decrypt(aliceAddr, a2.ciphertext, a2.messageType)).toBe("a2");
    const a3 = await alice.engine.encrypt(bobAddr, "a3");
    expect(await bob.engine.decrypt(aliceAddr, a3.ciphertext, a3.messageType)).toBe("a3");
  });
});
