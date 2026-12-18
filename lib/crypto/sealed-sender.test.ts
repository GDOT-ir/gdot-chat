import { describe, expect, it } from "vitest";
import { ed25519, x25519 } from "@noble/curves/ed25519";
import { randomBytes } from "@noble/hashes/utils.js";
import {
  SEALED_PADDING_BUCKET_BYTES,
  SENDER_CERT_TOTAL_LENGTH,
  SealedSenderError,
  generateDeliveryAccessKey,
  hashDeliveryAccessKey,
  sealEnvelope,
  signSenderCertificate,
  unsealEnvelope,
  verifySenderCertificate,
} from "./sealed-sender";

const SERVER_ID = "11111111-2222-5333-8444-555555555555";
const ALICE_USER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ALICE_DEV = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const BOB_DEV = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const OTHER_DEV = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

describe("sealed-sender crypto (gdot/sender-cert/v1 & gdot/sealed-sender/v1)", () => {
  const certSeed = randomBytes(32);
  const certPub = ed25519.getPublicKey(certSeed);
  const alicePriv = x25519.utils.randomPrivateKey();
  const alicePub = x25519.getPublicKey(alicePriv);
  const bobPriv = x25519.utils.randomPrivateKey();
  const bobPub = x25519.getPublicKey(bobPriv);
  const now = 1_700_000_000_000;

  const makeCert = (overrides?: Partial<Parameters<typeof signSenderCertificate>[1]>) =>
    signSenderCertificate(certSeed, {
      serverId: SERVER_ID,
      userId: ALICE_USER,
      deviceId: ALICE_DEV,
      identityKey: alicePub,
      listVersion: 3,
      issuedAtMs: now - 1000,
      expiresAtMs: now + 24 * 3600 * 1000,
      ...overrides,
    });

  it("signs and verifies a sender certificate", () => {
    const cert = makeCert();
    expect(cert.length).toBe(SENDER_CERT_TOTAL_LENGTH);
    const parsed = verifySenderCertificate({
      certBytes: cert,
      pinnedCertPublicKey: certPub,
      expectedServerId: SERVER_ID,
      nowMs: now,
    });
    expect(parsed.userId).toBe(ALICE_USER);
    expect(parsed.deviceId).toBe(ALICE_DEV);
    expect(parsed.listVersion).toBe(3);
    expect(parsed.identityKey32).toEqual(alicePub);
  });

  it("rejects tampered signature, wrong server, expired cert, and future cert", () => {
    const cert = makeCert();
    const tampered = cert.slice();
    tampered[tampered.length - 1]! ^= 0xff;
    expect(() => verifySenderCertificate({ certBytes: tampered, pinnedCertPublicKey: certPub, expectedServerId: SERVER_ID, nowMs: now })).toThrow(SealedSenderError);
    expect(() => verifySenderCertificate({ certBytes: cert, pinnedCertPublicKey: certPub, expectedServerId: "99999999-9999-5999-8999-999999999999", nowMs: now })).toThrow(/serverId/);
    const expired = makeCert({ expiresAtMs: now - 10 * 60 * 1000 });
    expect(() => verifySenderCertificate({ certBytes: expired, pinnedCertPublicKey: certPub, expectedServerId: SERVER_ID, nowMs: now })).toThrow(/expired/);
    const future = makeCert({ issuedAtMs: now + 10 * 60 * 1000 });
    expect(() => verifySenderCertificate({ certBytes: future, pinnedCertPublicKey: certPub, expectedServerId: SERVER_ID, nowMs: now })).toThrow(/future/);
  });

  it("round-trips sealed envelope with 0x05-prefixed Signal key and bucketed padding", () => {
    const cert = makeCert();
    const signalCt = new TextEncoder().encode("double-ratchet-ciphertext-bytes");
    const prefixedBobPub = new Uint8Array(33);
    prefixedBobPub[0] = 0x05;
    prefixedBobPub.set(bobPub, 1);
    const sealed = sealEnvelope({
      serverId: SERVER_ID,
      recipientDeviceId: BOB_DEV,
      recipientIdentityKey: prefixedBobPub,
      senderCertBytes: cert,
      innerMessageType: 3,
      signalCiphertext: signalCt,
    });
    expect((sealed.length - 61) % SEALED_PADDING_BUCKET_BYTES).toBe(0);
    const opened = unsealEnvelope({
      sealedBytes: sealed,
      serverId: SERVER_ID,
      recipientDeviceId: BOB_DEV,
      recipientIdentityPrivateKey: bobPriv,
      recipientIdentityPublicKey: prefixedBobPub,
    });
    expect(opened.innerMessageType).toBe(3);
    expect(opened.signalCiphertext).toEqual(signalCt);
    expect(opened.senderCertBytes).toEqual(cert);
  });

  it("rejects wrong recipient key, cross-device replay, and tampered bytes", () => {
    const cert = makeCert();
    const sealed = sealEnvelope({
      serverId: SERVER_ID,
      recipientDeviceId: BOB_DEV,
      recipientIdentityKey: bobPub,
      senderCertBytes: cert,
      innerMessageType: 2,
      signalCiphertext: new Uint8Array([1, 2, 3, 4]),
    });
    const evePriv = x25519.utils.randomPrivateKey();
    const evePub = x25519.getPublicKey(evePriv);
    expect(() => unsealEnvelope({ sealedBytes: sealed, serverId: SERVER_ID, recipientDeviceId: BOB_DEV, recipientIdentityPrivateKey: evePriv, recipientIdentityPublicKey: evePub })).toThrow(SealedSenderError);
    expect(() => unsealEnvelope({ sealedBytes: sealed, serverId: SERVER_ID, recipientDeviceId: OTHER_DEV, recipientIdentityPrivateKey: bobPriv, recipientIdentityPublicKey: bobPub })).toThrow(SealedSenderError);
    const tampered = sealed.slice();
    tampered[tampered.length - 5]! ^= 0x01;
    expect(() => unsealEnvelope({ sealedBytes: tampered, serverId: SERVER_ID, recipientDeviceId: BOB_DEV, recipientIdentityPrivateKey: bobPriv, recipientIdentityPublicKey: bobPub })).toThrow(SealedSenderError);
  });

  it("hashes 16-byte delivery access keys deterministically", () => {
    const k1 = generateDeliveryAccessKey();
    const k2 = generateDeliveryAccessKey();
    expect(k1.length).toBe(16);
    expect(hashDeliveryAccessKey(k1).length).toBe(32);
    expect(hashDeliveryAccessKey(k1)).toEqual(hashDeliveryAccessKey(k1));
    expect(hashDeliveryAccessKey(k1)).not.toEqual(hashDeliveryAccessKey(k2));
  });
});
