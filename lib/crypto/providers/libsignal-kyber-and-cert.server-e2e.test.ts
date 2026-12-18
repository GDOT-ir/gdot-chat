/**
 * Round 7 Phase 7a — Server E2E cross-verification between:
 *  - .NET server Kyber-1024 prekey upload/claim/fallback + LibSignalSenderCertBuilder
 *  - Official Rust @signalapp/libsignal-client (0.109.3) via NodeLibSignalProvider
 */
import { describe, expect, it } from "vitest";
import { base64ToBytes, bytesToBase64 } from "@/lib/crypto/encoding";
import {
  InMemorySignalCryptoStores,
  SignalCiphertextType,
  type SignalAddress,
} from "@/lib/crypto/signal-crypto-provider";
import { NodeLibSignalProvider } from "@/lib/crypto/providers/node-libsignal-provider";
import { newMikUser } from "@/lib/test/server-e2e/mik-phone";

const API_BASE = (process.env.EXPO_PUBLIC_API_URL || "http://127.0.0.1:5066/v1").replace(/\/v1\/?$/, "");
const enc = new TextEncoder();
const dec = new TextDecoder();

describe("Round 7a Kyber-1024 PreKeys & libsignal SenderCertificate (server E2E)", () => {
  const provider = new NodeLibSignalProvider();

  it("uploads real Kyber-1024 prekeys, validates C#-issued libsignal SenderCertificate, and completes sealed PQXDH round-trip", async () => {
    const infoRes = await fetch(API_BASE + "/v1/server/info", {
      headers: { "X-Gdot-Client": "1.0.0" },
    });
    expect(infoRes.status).toBe(200);
    const info = (await infoRes.json()) as {
      sealedSender: boolean;
      libSignalTrustRootPublicKey: string | null;
    };
    expect(info.sealedSender).toBe(true);
    expect(info.libSignalTrustRootPublicKey).toBeTruthy();
    const trustRootPub = base64ToBytes(info.libSignalTrustRootPublicKey!);
    expect(trustRootPub.length).toBe(33);
    expect(trustRootPub[0]).toBe(0x05);

    const alice = await newMikUser("r7a_alice");
    const bob = await newMikUser("r7a_bob");
    try {
      const alicePriv = (await alice.phone.cryptoKeyStore.getIdentityPrivateKey())!;
      const bobPriv = (await bob.phone.cryptoKeyStore.getIdentityPrivateKey())!;

      // Build NodeLibSignalProvider stores for Alice & Bob using their registered identity keys
      const aliceStores = new InMemorySignalCryptoStores(
        { publicKey: alice.phone.identityKey, privateKey: alicePriv },
        1001
      );
      const bobStores = new InMemorySignalCryptoStores(
        { publicKey: bob.phone.identityKey, privateKey: bobPriv },
        2002
      );

      // Generate Bob's SignedPreKey, OneTimePreKeys, Last-Resort Kyber-1024 PreKey, and One-Time Kyber-1024 PreKey
      const bobSpkId = 500;
      const bobSpkPair = await provider.generateEcKeyPair();
      const bobSpkSig = await provider.xeddsaSign(bobPriv, bobSpkPair.publicKey);
      await bobStores.signedPreKey.saveSignedPreKey(
        bobSpkId,
        await provider.createSignedPreKeyRecord(bobSpkId, Date.now(), bobSpkPair, bobSpkSig)
      );

      const bobOtkIds = [601, 602, 603];
      const bobOtks: { keyId: number; publicKeyBase64: string }[] = [];
      for (const id of bobOtkIds) {
        const kp = await provider.generateEcKeyPair();
        await bobStores.preKey.savePreKey(id, await provider.createPreKeyRecord(id, kp));
        bobOtks.push({ keyId: id, publicKeyBase64: bytesToBase64(kp.publicKey) });
      }

      const bobLrKyber = await provider.createKyberPreKeyRecord(9000, Date.now(), bobPriv);
      const bobOtKyber = await provider.createKyberPreKeyRecord(7001, Date.now(), bobPriv);
      await bobStores.kyberPreKey.saveKyberPreKey(bobLrKyber.keyId, bobLrKyber.record);
      await bobStores.kyberPreKey.saveKyberPreKey(bobOtKyber.keyId, bobOtKyber.record);

      // Upload Bob's prekeys (including Kyber-1024) to the real .NET server
      await bob.stack.apiClient.put("/devices/" + bob.phone.deviceId + "/prekeys", {
        signedPreKey: {
          keyId: bobSpkId,
          publicKeyBase64: bytesToBase64(bobSpkPair.publicKey),
          signatureBase64: bytesToBase64(bobSpkSig),
        },
        oneTimePreKeys: bobOtks,
        lastResortKyberPreKey: {
          keyId: bobLrKyber.keyId,
          publicKeyBase64: bytesToBase64(bobLrKyber.publicKey),
          signatureBase64: bytesToBase64(bobLrKyber.signature),
        },
        oneTimeKyberPreKeys: [
          {
            keyId: bobOtKyber.keyId,
            publicKeyBase64: bytesToBase64(bobOtKyber.publicKey),
            signatureBase64: bytesToBase64(bobOtKyber.signature),
          },
        ],
      });

      // Drain any initial one-time Kyber prekeys registered at device setup until 7001 is served
      type BundleRes = {
        userId: string;
        deviceId: string;
        registrationId: number;
        identityKeyPublicBase64: string;
        signedPreKey: { keyId: number; publicKeyBase64: string; signatureBase64: string };
        oneTimePreKey: { keyId: number; publicKeyBase64: string } | null;
        kyberPreKey: { keyId: number; publicKeyBase64: string; signatureBase64: string } | null;
      };
      let bundle1!: BundleRes;
      for (let i = 0; i < 30; i++) {
        bundle1 = await alice.stack.apiClient.get<BundleRes>(
          "/users/" + bob.stack.userId + "/devices/" + bob.phone.deviceId + "/prekey-bundle"
        );
        if (bundle1.kyberPreKey?.keyId === 7001) break;
      }

      expect(bundle1.kyberPreKey).toBeTruthy();
      expect(bundle1.kyberPreKey!.keyId).toBe(7001);

      // Fetch #2 -> one-time Kyber exhausted, falls back to last-resort 9000
      const bundle2 = await alice.stack.apiClient.get<{
        kyberPreKey: { keyId: number } | null;
      }>("/users/" + bob.stack.userId + "/devices/" + bob.phone.deviceId + "/prekey-bundle");
      expect(bundle2.kyberPreKey?.keyId).toBe(9000);

      // Alice fetches her server-issued libsignal SenderCertificate
      const certDto = await alice.stack.apiClient.get<{
        certificateBase64: string;
        libSignalCertificateBase64: string | null;
      }>("/sealed/sender-certificate");
      expect(certDto.libSignalCertificateBase64).toBeTruthy();
      const aliceLibSignalCert = base64ToBytes(certDto.libSignalCertificateBase64!);

      // Validate the C#-issued protobuf SenderCertificate inside official Rust libsignal!
      const nowMs = Date.now();
      const certInfo = await provider.validateSenderCertificate(
        aliceLibSignalCert,
        trustRootPub,
        nowMs
      );
      expect(certInfo.valid).toBe(true);
      expect(certInfo.senderUuid).toBe(alice.phone.deviceId);
      expect(certInfo.senderE164).toBe(alice.stack.userId);
      expect(certInfo.senderDeviceId).toBe(1);

      // Complete a real PQXDH + Sealed Sender round-trip using the server's bundle + server's SenderCertificate!
      const aliceAddr: SignalAddress = { name: alice.phone.deviceId, deviceId: 1 };
      const bobAddr: SignalAddress = { name: bob.phone.deviceId, deviceId: 1 };

      expect(bundle1.oneTimePreKey).toBeTruthy();

      await provider.processPreKeyBundle(aliceStores, bobAddr, aliceAddr, {
        registrationId: bundle1.registrationId,
        deviceId: 1,
        preKeyId: null,
        preKeyPublic: null,
        signedPreKeyId: bundle1.signedPreKey.keyId,
        signedPreKeyPublic: base64ToBytes(bundle1.signedPreKey.publicKeyBase64),
        signedPreKeySignature: base64ToBytes(bundle1.signedPreKey.signatureBase64),
        identityKey: base64ToBytes(bundle1.identityKeyPublicBase64),
        kyberPreKeyId: bundle1.kyberPreKey!.keyId,
        kyberPreKeyPublic: base64ToBytes(bundle1.kyberPreKey!.publicKeyBase64),
        kyberPreKeySignature: base64ToBytes(bundle1.kyberPreKey!.signatureBase64),
      });

      const sealed = await provider.sealedSenderEncryptMessage(
        aliceStores,
        bobAddr,
        alice.phone.deviceId,
        1,
        aliceLibSignalCert,
        enc.encode("round7a pqxdh + csharp libsignal cert works!")
      );

      const decrypted = await provider.sealedSenderDecryptMessage(
        bobStores,
        bob.phone.deviceId,
        1,
        trustRootPub,
        nowMs,
        sealed
      );
      expect(dec.decode(decrypted.plaintext)).toBe("round7a pqxdh + csharp libsignal cert works!");
      expect(decrypted.senderUuid).toBe(alice.phone.deviceId);
      expect(decrypted.senderE164).toBe(alice.stack.userId);
      expect(decrypted.senderDeviceId).toBe(1);
      expect(decrypted.ciphertextMessageType).toBe(SignalCiphertextType.PREKEY);
    } finally {
      await alice.stack.syncService.stop();
      await bob.stack.syncService.stop();
    }
  });
});
