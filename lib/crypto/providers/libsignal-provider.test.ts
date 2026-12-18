import { describe, expect, it, vi } from "vitest";
import * as LibSignal from "@signalapp/libsignal-client";
import { FingerprintGenerator } from "@privacyresearch/libsignal-protocol-typescript";
import {
  InMemorySignalCryptoStores,
  SignalCiphertextType,
  SignalContentHint,
  type SignalAddress,
  type SignalPreKeyBundle,
} from "../signal-crypto-provider";
import { NodeLibSignalProvider } from "./node-libsignal-provider";
import { NativeLibSignalProvider } from "./native-libsignal-provider";
import type { GdotLibSignalNativeModule } from "../../../modules/gdot-libsignal/src";

const enc = new TextEncoder();
const dec = new TextDecoder();

interface TestActor {
  uuid: string;
  deviceId: number;
  address: SignalAddress;
  registrationId: number;
  identity: { publicKey: Uint8Array; privateKey: Uint8Array };
  stores: InMemorySignalCryptoStores;
  preKeyId: number;
  preKeyPublic: Uint8Array;
  signedPreKeyId: number;
  signedPreKeyPublic: Uint8Array;
  signedPreKeySignature: Uint8Array;
  kyberPreKeyId: number;
  kyberPreKeyPublic: Uint8Array;
  kyberPreKeySignature: Uint8Array;
  bundle(includeOneTimePreKey?: boolean): SignalPreKeyBundle;
}

async function createActor(
  provider: NodeLibSignalProvider,
  uuid: string,
  deviceId = 1
): Promise<TestActor> {
  const identity = await provider.generateIdentityKeyPair();
  const registrationId = await provider.generateRegistrationId();
  const stores = new InMemorySignalCryptoStores(identity, registrationId);

  const preKeyId = 101;
  const preKeyPair = await provider.generateEcKeyPair();
  const preKeyRec = await provider.createPreKeyRecord(preKeyId, preKeyPair);
  await stores.preKey.savePreKey(preKeyId, preKeyRec);

  const signedPreKeyId = 202;
  const signedPreKeyPair = await provider.generateEcKeyPair();
  const signedPreKeySig = await provider.xeddsaSign(identity.privateKey, signedPreKeyPair.publicKey);
  const signedPreKeyRec = await provider.createSignedPreKeyRecord(
    signedPreKeyId,
    Date.now(),
    signedPreKeyPair,
    signedPreKeySig
  );
  await stores.signedPreKey.saveSignedPreKey(signedPreKeyId, signedPreKeyRec);

  const kyberPreKeyId = 303;
  const kyberGen = await provider.createKyberPreKeyRecord(
    kyberPreKeyId,
    Date.now(),
    identity.privateKey
  );
  await stores.kyberPreKey.saveKyberPreKey(kyberPreKeyId, kyberGen.record);

  const address: SignalAddress = { name: uuid, deviceId };
  return {
    uuid,
    deviceId,
    address,
    registrationId,
    identity,
    stores,
    preKeyId,
    preKeyPublic: preKeyPair.publicKey,
    signedPreKeyId,
    signedPreKeyPublic: signedPreKeyPair.publicKey,
    signedPreKeySignature: signedPreKeySig,
    kyberPreKeyId,
    kyberPreKeyPublic: kyberGen.publicKey,
    kyberPreKeySignature: kyberGen.signature,
    bundle(includeOneTimePreKey = true): SignalPreKeyBundle {
      return {
        registrationId,
        deviceId,
        preKeyId: includeOneTimePreKey ? preKeyId : null,
        preKeyPublic: includeOneTimePreKey ? preKeyPair.publicKey : null,
        signedPreKeyId,
        signedPreKeyPublic: signedPreKeyPair.publicKey,
        signedPreKeySignature: signedPreKeySig,
        identityKey: identity.publicKey,
        kyberPreKeyId,
        kyberPreKeyPublic: kyberGen.publicKey,
        kyberPreKeySignature: kyberGen.signature,
      };
    },
  };
}

function issueTestSenderCert(
  trustRoot: LibSignal.PrivateKey,
  serverKey: LibSignal.PrivateKey,
  actor: TestActor,
  expiresMs: number
): Uint8Array {
  const serverCert = LibSignal.ServerCertificate.new(1, serverKey.getPublicKey(), trustRoot);
  const senderCert = LibSignal.SenderCertificate.new(
    actor.uuid,
    null,
    actor.deviceId,
    LibSignal.PublicKey.deserialize(Buffer.from(actor.identity.publicKey)),
    expiresMs,
    serverCert,
    serverKey
  );
  return new Uint8Array(senderCert.serialize());
}

describe("NodeLibSignalProvider (Option 3 full libsignal stack)", () => {
  const provider = new NodeLibSignalProvider();

  describe("1:1 PQXDH + Double Ratchet", () => {
    it("establishes a PQXDH session and exchanges multi-turn messages", async () => {
      const alice = await createActor(provider, "11111111-1111-4111-8111-111111111111");
      const bob = await createActor(provider, "22222222-2222-4222-8222-222222222222");

      await provider.processPreKeyBundle(alice.stores, bob.address, alice.address, bob.bundle(true));

      const ct1 = await provider.signalEncrypt(
        alice.stores,
        bob.address,
        alice.address,
        enc.encode("hello bob pqxdh")
      );
      expect(ct1.type).toBe(SignalCiphertextType.PREKEY);

      const pt1 = await provider.signalDecrypt(bob.stores, alice.address, bob.address, ct1);
      expect(dec.decode(pt1)).toBe("hello bob pqxdh");
      expect(bob.stores.removedPreKeyIds).toContain(bob.preKeyId);
      expect(bob.stores.usedKyberPreKeys.length).toBe(1);
      expect(bob.stores.usedKyberPreKeys[0].kyberPreKeyId).toBe(bob.kyberPreKeyId);

      // Bob replies (Whisper)
      const ct2 = await provider.signalEncrypt(
        bob.stores,
        alice.address,
        bob.address,
        enc.encode("hello alice ratchet")
      );
      expect(ct2.type).toBe(SignalCiphertextType.WHISPER);

      const pt2 = await provider.signalDecrypt(alice.stores, bob.address, alice.address, ct2);
      expect(dec.decode(pt2)).toBe("hello alice ratchet");
    });

    it("handles out-of-order messages and skipped message keys", async () => {
      const alice = await createActor(provider, "11111111-1111-4111-8111-111111111112");
      const bob = await createActor(provider, "22222222-2222-4222-8222-222222222223");

      await provider.processPreKeyBundle(alice.stores, bob.address, alice.address, bob.bundle(true));
      const m1 = await provider.signalEncrypt(alice.stores, bob.address, alice.address, enc.encode("msg-1"));
      const m2 = await provider.signalEncrypt(alice.stores, bob.address, alice.address, enc.encode("msg-2"));
      const m3 = await provider.signalEncrypt(alice.stores, bob.address, alice.address, enc.encode("msg-3"));

      // Deliver out of order: m3, then m1, then m2
      const p3 = await provider.signalDecrypt(bob.stores, alice.address, bob.address, m3);
      const p1 = await provider.signalDecrypt(bob.stores, alice.address, bob.address, m1);
      const p2 = await provider.signalDecrypt(bob.stores, alice.address, bob.address, m2);

      expect(dec.decode(p3)).toBe("msg-3");
      expect(dec.decode(p1)).toBe("msg-1");
      expect(dec.decode(p2)).toBe("msg-2");
    });

    it("supports PQXDH without an EC one-time prekey (last-resort Kyber + SignedPreKey)", async () => {
      const alice = await createActor(provider, "11111111-1111-4111-8111-111111111113");
      const bob = await createActor(provider, "22222222-2222-4222-8222-222222222224");

      await provider.processPreKeyBundle(alice.stores, bob.address, alice.address, bob.bundle(false));
      const ct = await provider.signalEncrypt(alice.stores, bob.address, alice.address, enc.encode("last-resort"));
      const pt = await provider.signalDecrypt(bob.stores, alice.address, bob.address, ct);
      expect(dec.decode(pt)).toBe("last-resort");
      expect(bob.stores.removedPreKeyIds).toEqual([]);
      expect(bob.stores.usedKyberPreKeys.length).toBe(1);
    });
  });

  describe("Identity, Safety Number, and XEdDSA compatibility", () => {
    it("produces the exact same 60-digit safety number as the legacy TS FingerprintGenerator", async () => {
      const alice = await provider.generateIdentityKeyPair();
      const bob = await provider.generateIdentityKeyPair();
      const aliceId = "user-alice-uuid";
      const bobId = "user-bob-uuid";

      const official = await provider.generateSafetyNumber({
        iterations: 5200,
        version: 0,
        localIdentifier: enc.encode(aliceId),
        localIdentityKey: alice.publicKey,
        remoteIdentifier: enc.encode(bobId),
        remoteIdentityKey: bob.publicKey,
      });

      const legacyGen = new FingerprintGenerator(5200);
      const legacy = await legacyGen.createFor(
        aliceId,
        alice.publicKey.slice().buffer,
        bobId,
        bob.publicKey.slice().buffer
      );

      expect(official.displayable).toBe(legacy);
      expect(official.displayable).toHaveLength(60);
    });

    it("signs and verifies XEdDSA signatures and rejects tampered payloads", async () => {
      const kp = await provider.generateIdentityKeyPair();
      const payload = enc.encode("gdot-xeddsa-test-payload");
      const sig = await provider.xeddsaSign(kp.privateKey, payload);
      expect(sig.length).toBe(64);
      expect(await provider.xeddsaVerify(kp.publicKey, payload, sig)).toBe(true);

      const tampered = new Uint8Array(payload);
      tampered[0] ^= 0xff;
      expect(await provider.xeddsaVerify(kp.publicKey, tampered, sig)).toBe(false);
    });
  });

  describe("Group Sender Keys", () => {
    it("distributes sender keys, encrypts/decrypts across 3 members, and supports rotation", async () => {
      const alice = await createActor(provider, "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
      const bob = await createActor(provider, "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb");
      const carol = await createActor(provider, "cccccccc-cccc-4ccc-8ccc-cccccccccccc");

      const groupDistId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

      // Alice creates sender key distribution message and sends to Bob and Carol
      const skdm = await provider.createSenderKeyDistributionMessage(
        alice.stores,
        alice.address,
        groupDistId
      );
      await provider.processSenderKeyDistributionMessage(bob.stores, alice.address, skdm);
      await provider.processSenderKeyDistributionMessage(carol.stores, alice.address, skdm);

      const g1 = await provider.groupEncrypt(
        alice.stores,
        alice.address,
        groupDistId,
        enc.encode("group hello #1")
      );
      expect(g1.type).toBe(SignalCiphertextType.SENDERKEY);

      const g2 = await provider.groupEncrypt(
        alice.stores,
        alice.address,
        groupDistId,
        enc.encode("group hello #2")
      );

      // Bob receives in order; Carol receives out of order
      expect(dec.decode(await provider.groupDecrypt(bob.stores, alice.address, g1.body))).toBe(
        "group hello #1"
      );
      expect(dec.decode(await provider.groupDecrypt(bob.stores, alice.address, g2.body))).toBe(
        "group hello #2"
      );

      expect(dec.decode(await provider.groupDecrypt(carol.stores, alice.address, g2.body))).toBe(
        "group hello #2"
      );
      expect(dec.decode(await provider.groupDecrypt(carol.stores, alice.address, g1.body))).toBe(
        "group hello #1"
      );

      // Rotate sender key (e.g., member removed -> new distributionId)
      const rotatedDistId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
      const skdm2 = await provider.createSenderKeyDistributionMessage(
        alice.stores,
        alice.address,
        rotatedDistId
      );
      await provider.processSenderKeyDistributionMessage(bob.stores, alice.address, skdm2);

      const g3 = await provider.groupEncrypt(
        alice.stores,
        alice.address,
        rotatedDistId,
        enc.encode("post-rotation secret")
      );
      expect(dec.decode(await provider.groupDecrypt(bob.stores, alice.address, g3.body))).toBe(
        "post-rotation secret"
      );
      // Carol did NOT get the rotated key -> must fail to decrypt
      await expect(
        provider.groupDecrypt(carol.stores, alice.address, g3.body)
      ).rejects.toThrow();
    });
  });

  describe("libsignal Sealed Sender (1:1 + multi-recipient group)", () => {
    it("validates valid SenderCertificate and rejects expired or wrong-trust-root certs", async () => {
      const trustRoot = LibSignal.PrivateKey.generate();
      const wrongRoot = LibSignal.PrivateKey.generate();
      const serverKey = LibSignal.PrivateKey.generate();
      const alice = await createActor(provider, "11111111-aaaa-4111-8111-111111111111");

      const now = 1_797_600_000_000;
      const certBytes = issueTestSenderCert(trustRoot, serverKey, alice, now + 86_400_000);

      const ok = await provider.validateSenderCertificate(
        certBytes,
        new Uint8Array(trustRoot.getPublicKey().serialize()),
        now
      );
      expect(ok.valid).toBe(true);
      expect(ok.senderUuid).toBe(alice.uuid);
      expect(ok.senderDeviceId).toBe(alice.deviceId);
      expect(ok.serverKeyId).toBe(1);

      const expired = await provider.validateSenderCertificate(
        certBytes,
        new Uint8Array(trustRoot.getPublicKey().serialize()),
        now + 90_000_000
      );
      expect(expired.valid).toBe(false);

      const badRoot = await provider.validateSenderCertificate(
        certBytes,
        new Uint8Array(wrongRoot.getPublicKey().serialize()),
        now
      );
      expect(badRoot.valid).toBe(false);
    });

    it("encrypts and decrypts 1:1 sealed PreKey and Whisper messages and rejects bad trust root", async () => {
      const trustRoot = LibSignal.PrivateKey.generate();
      const wrongRoot = LibSignal.PrivateKey.generate();
      const serverKey = LibSignal.PrivateKey.generate();
      const trustRootPub = new Uint8Array(trustRoot.getPublicKey().serialize());

      const alice = await createActor(provider, "11111111-bbbb-4111-8111-111111111111");
      const bob = await createActor(provider, "22222222-bbbb-4222-8222-222222222222");

      const now = 1_797_600_000_000;
      const aliceCert = issueTestSenderCert(trustRoot, serverKey, alice, now + 86_400_000);
      const bobCert = issueTestSenderCert(trustRoot, serverKey, bob, now + 86_400_000);

      await provider.processPreKeyBundle(alice.stores, bob.address, alice.address, bob.bundle(true));

      // Sealed PreKey message (Alice -> Bob)
      const sealed1 = await provider.sealedSenderEncryptMessage(
        alice.stores,
        bob.address,
        alice.uuid,
        alice.deviceId,
        aliceCert,
        enc.encode("sealed first message")
      );

      // Wrong trust root must reject
      await expect(
        provider.sealedSenderDecryptMessage(
          bob.stores,
          bob.uuid,
          bob.deviceId,
          new Uint8Array(wrongRoot.getPublicKey().serialize()),
          now,
          sealed1
        )
      ).rejects.toThrow();

      // Expired timestamp must reject
      await expect(
        provider.sealedSenderDecryptMessage(
          bob.stores,
          bob.uuid,
          bob.deviceId,
          trustRootPub,
          now + 90_000_000,
          sealed1
        )
      ).rejects.toThrow();

      // Valid decrypt
      const dec1 = await provider.sealedSenderDecryptMessage(
        bob.stores,
        bob.uuid,
        bob.deviceId,
        trustRootPub,
        now,
        sealed1
      );
      expect(dec.decode(dec1.plaintext)).toBe("sealed first message");
      expect(dec1.senderUuid).toBe(alice.uuid);
      expect(dec1.senderDeviceId).toBe(alice.deviceId);
      expect(dec1.ciphertextMessageType).toBe(SignalCiphertextType.PREKEY);

      // Sealed Whisper reply (Bob -> Alice)
      const sealed2 = await provider.sealedSenderEncryptMessage(
        bob.stores,
        alice.address,
        bob.uuid,
        bob.deviceId,
        bobCert,
        enc.encode("sealed reply")
      );
      const dec2 = await provider.sealedSenderDecryptMessage(
        alice.stores,
        alice.uuid,
        alice.deviceId,
        trustRootPub,
        now,
        sealed2
      );
      expect(dec.decode(dec2.plaintext)).toBe("sealed reply");
      expect(dec2.senderUuid).toBe(bob.uuid);
      expect(dec2.ciphertextMessageType).toBe(SignalCiphertextType.WHISPER);
    });

    it("encrypts and decrypts multi-recipient sealed SenderKey group messages", async () => {
      const trustRoot = LibSignal.PrivateKey.generate();
      const serverKey = LibSignal.PrivateKey.generate();
      const trustRootPub = new Uint8Array(trustRoot.getPublicKey().serialize());
      const now = 1_797_600_000_000;

      const alice = await createActor(provider, "11111111-cccc-4111-8111-111111111111");
      const bob = await createActor(provider, "22222222-cccc-4222-8222-222222222222");
      const carol = await createActor(provider, "33333333-cccc-4333-8333-333333333333");

      const aliceCert = issueTestSenderCert(trustRoot, serverKey, alice, now + 86_400_000);

      // Establish 1:1 sessions (required for multi-recipient sealed sender)
      await provider.processPreKeyBundle(alice.stores, bob.address, alice.address, bob.bundle(true));
      await provider.processPreKeyBundle(alice.stores, carol.address, alice.address, carol.bundle(true));

      // Distribute Alice's SenderKey to Bob & Carol
      const groupDistId = "44444444-cccc-4444-8444-444444444444";
      const groupIdBytes = enc.encode("gdot-group-4444");
      const skdm = await provider.createSenderKeyDistributionMessage(
        alice.stores,
        alice.address,
        groupDistId
      );
      await provider.processSenderKeyDistributionMessage(bob.stores, alice.address, skdm);
      await provider.processSenderKeyDistributionMessage(carol.stores, alice.address, skdm);

      // Alice encrypts group message with SenderKey, then multi-recipient seals it for Bob & Carol
      const innerGroupCt = await provider.groupEncrypt(
        alice.stores,
        alice.address,
        groupDistId,
        enc.encode("sealed group broadcast")
      );
      const multi = await provider.sealedSenderMultiRecipientEncrypt(
        alice.stores,
        [bob.address, carol.address],
        alice.uuid,
        alice.deviceId,
        aliceCert,
        innerGroupCt,
        { contentHint: SignalContentHint.RESENDABLE, groupId: groupIdBytes }
      );

      // Fan out to Bob and Carol
      const forBob = await provider.sealedSenderExtractForRecipient(multi, bob.uuid);
      const forCarol = await provider.sealedSenderExtractForRecipient(multi, carol.uuid);

      const bobDec = await provider.sealedSenderDecryptMessage(
        bob.stores,
        bob.uuid,
        bob.deviceId,
        trustRootPub,
        now,
        forBob
      );
      expect(dec.decode(bobDec.plaintext)).toBe("sealed group broadcast");
      expect(bobDec.senderUuid).toBe(alice.uuid);
      expect(bobDec.ciphertextMessageType).toBe(SignalCiphertextType.SENDERKEY);
      expect(bobDec.groupId && dec.decode(bobDec.groupId)).toBe("gdot-group-4444");

      const carolDec = await provider.sealedSenderDecryptMessage(
        carol.stores,
        carol.uuid,
        carol.deviceId,
        trustRootPub,
        now,
        forCarol
      );
      expect(dec.decode(carolDec.plaintext)).toBe("sealed group broadcast");
      expect(carolDec.senderUuid).toBe(alice.uuid);
      expect(carolDec.ciphertextMessageType).toBe(SignalCiphertextType.SENDERKEY);
    });
  });

  describe("NativeLibSignalProvider bridge", () => {
    it("marshals store snapshots to the native module and applies returned mutations", async () => {
      const idPair = await provider.generateIdentityKeyPair();
      const stores = new InMemorySignalCryptoStores(idPair, 42);
      const remote: SignalAddress = { name: "99999999-9999-4999-8999-999999999999", deviceId: 1 };
      const local: SignalAddress = { name: "88888888-8888-4888-8888-888888888888", deviceId: 1 };

      const mockNative = {
        isAvailable: () => true,
        signalEncrypt: vi.fn(async () => ({
          type: SignalCiphertextType.WHISPER,
          bodyBase64: Buffer.from("cipher-bytes").toString("base64"),
          mutations: {
            updatedSessions: {
              "99999999-9999-4999-8999-999999999999:1": Buffer.from("new-session").toString("base64"),
            },
            updatedIdentities: {},
            removedPreKeyIds: [],
            usedKyberPreKeys: [],
            updatedSenderKeys: {},
          },
        })),
      } as unknown as GdotLibSignalNativeModule;

      const nativeProvider = new NativeLibSignalProvider(mockNative);
      const ct = await nativeProvider.signalEncrypt(stores, remote, local, enc.encode("hi"));

      expect(ct.type).toBe(SignalCiphertextType.WHISPER);
      expect(dec.decode(ct.body)).toBe("cipher-bytes");
      expect(mockNative.signalEncrypt).toHaveBeenCalledTimes(1);
      const saved = await stores.session.loadSession(remote);
      expect(saved && dec.decode(saved)).toBe("new-session");
    });
  });
});
