import { describe, expect, it, vi } from "vitest";
import { ed25519, x25519 } from "@noble/curves/ed25519";
import { randomBytes } from "@noble/hashes/utils.js";
import { bytesToBase64 } from "@/lib/crypto/encoding";
import { SealedSenderError, signSenderCertificate } from "@/lib/crypto/sealed-sender";
import { InMemorySealedSenderStore, SealedSenderService } from "./sealed-sender-service";
import type { SealedSenderApi } from "@/lib/api/sealed-sender-api";

const SERVER_ID = "11111111-2222-5333-8444-555555555555";
const ALICE_U = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ALICE_D = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const BOB_U = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const BOB_D = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

describe("SealedSenderService", () => {
  const certSeed = randomBytes(32);
  const certPub = ed25519.getPublicKey(certSeed);
  const alicePriv = x25519.utils.randomPrivateKey();
  const alicePub = x25519.getPublicKey(alicePriv);
  const bobPriv = x25519.utils.randomPrivateKey();
  const bobPub = x25519.getPublicKey(bobPriv);
  const now = 1_700_000_000_000;

  function makePair() {
    const aliceCert = signSenderCertificate(certSeed, {
      serverId: SERVER_ID, userId: ALICE_U, deviceId: ALICE_D,
      identityKey: alicePub, listVersion: 1, issuedAtMs: now - 1000, expiresAtMs: now + 24 * 3600_000,
    });
    const sent: any[] = [];
    const aliceApi = {
      getSenderCertificate: vi.fn(async () => ({ certificateBase64: bytesToBase64(aliceCert), issuedAt: "", expiresAt: "", serverId: SERVER_ID })),
      updateDeliveryAccess: vi.fn(async () => {}),
      getUserCapabilities: vi.fn(async () => [{ deviceId: BOB_D, sealedSenderSupported: true, allowUnidentifiedFromAnyone: false }]),
      sendSealedMessage: vi.fn(async (req: any) => { sent.push(req); return { envelopeId: "env-1" }; }),
      sendSealedGroupMessage: vi.fn(async (_gid: string, req: any) => { sent.push(req); return { deliveredCount: req.sealed.length }; }),
      updateGroupDeliveryAccess: vi.fn(async () => {}),
    } as unknown as SealedSenderApi;

    const aliceStore = new InMemorySealedSenderStore();
    const alice = new SealedSenderService({
      api: aliceApi,
      store: aliceStore,
      getServerConfig: () => ({ serverId: SERVER_ID, senderCertPublicKey: bytesToBase64(certPub) }),
      getLocalIdentity: async () => ({ userId: ALICE_U, deviceId: ALICE_D, identityPublicKey: alicePub, identityPrivateKey: alicePriv }),
      lookupVerifiedDevice: async (u, d) => {
        if (u === BOB_U && d === BOB_D) return { active: true, identityKey: bobPub };
        if (u === ALICE_U && d === ALICE_D) return { active: true, identityKey: alicePub };
        return null;
      },
      clock: () => now,
    });

    const bobStore = new InMemorySealedSenderStore();
    const bob = new SealedSenderService({
      api: aliceApi,
      store: bobStore,
      getServerConfig: () => ({ serverId: SERVER_ID, senderCertPublicKey: bytesToBase64(certPub) }),
      getLocalIdentity: async () => ({ userId: BOB_U, deviceId: BOB_D, identityPublicKey: bobPub, identityPrivateKey: bobPriv }),
      lookupVerifiedDevice: async (u, d) => {
        if (u === ALICE_U && d === ALICE_D) return { active: true, identityKey: alicePub };
        return null;
      },
      clock: () => now,
    });
    return { alice, bob, aliceApi, aliceStore, bobStore, sent };
  }

  it("falls back when peer delivery key is missing, then seals & unseals once shared", async () => {
    const { alice, bob, sent } = makePair();
    const ct = bytesToBase64(new TextEncoder().encode("signal-cipher"));

    // Without Bob delivery access key -> returns null (caller falls back to identified).
    const skipped = await alice.trySendSealedMessage({ recipientUserId: BOB_U, recipientDeviceId: BOB_D, messageType: 3, ciphertextBase64: ct });
    expect(skipped).toBeNull();

    // Bob shares his delivery key; Alice remembers it and seals.
    const bobKey = await bob.getOwnDeliveryKeyBase64();
    await alice.rememberPeerDeliveryKey(BOB_D, bobKey);
    const res = await alice.trySendSealedMessage({ recipientUserId: BOB_U, recipientDeviceId: BOB_D, messageType: 3, ciphertextBase64: ct });
    expect(res).toEqual({ envelopeId: "env-1" });
    expect(sent).toHaveLength(1);
    expect(sent[0].accessKeyBase64).toBe(bobKey);

    // Bob unseals and recovers authenticated sender + inner ciphertext.
    const opened = await bob.unsealInboundEnvelope({
      id: "env-1", senderDeviceId: "", senderUserId: "", messageType: 0,
      ciphertextBase64: sent[0].sealedBase64, createdAt: new Date(now).toISOString(), sealed: true,
    });
    expect(opened.isOwnGroupEcho).toBe(false);
    expect(opened.envelope.senderUserId).toBe(ALICE_U);
    expect(opened.envelope.senderDeviceId).toBe(ALICE_D);
    expect(opened.envelope.messageType).toBe(3);
    expect(opened.envelope.ciphertextBase64).toBe(ct);
  });

  it("detects own-device group echo copy and rejects removed/mismatched sender devices", async () => {
    const { alice, aliceApi, sent } = makePair();
    (aliceApi.getUserCapabilities as any).mockImplementation(async (u: string) =>
      u === ALICE_U ? [{ deviceId: ALICE_D, sealedSenderSupported: true, allowUnidentifiedFromAnyone: true }]
                    : [{ deviceId: BOB_D, sealedSenderSupported: true, allowUnidentifiedFromAnyone: true }],
    );
    const ct = bytesToBase64(new Uint8Array([9, 8, 7]));
    const res = await alice.trySendSealedGroupMessage({
      groupId: "grp-1",
      targets: [{ userId: ALICE_U, deviceId: ALICE_D }, { userId: BOB_U, deviceId: BOB_D }],
      messageType: 4,
      ciphertextBase64: ct,
    });
    expect(res).toEqual({ deliveredCount: 2 });
    // Unique ciphertexts per recipient device
    expect(sent[0].sealed[0].sealedBase64).not.toBe(sent[0].sealed[1].sealedBase64);

    // Alice unseals her own group copy -> marked isOwnGroupEcho = true
    const echo = await alice.unsealInboundEnvelope({
      id: "g-1", senderDeviceId: "", senderUserId: "", messageType: 0, groupId: "grp-1",
      ciphertextBase64: sent[0].sealed[0].sealedBase64, createdAt: new Date(now).toISOString(), sealed: true,
    });
    expect(echo.isOwnGroupEcho).toBe(true);

    // If sender device is removed from verified list, recipient rejects with UNVERIFIED_SENDER.
    const removedBob = new SealedSenderService({
      api: aliceApi, store: new InMemorySealedSenderStore(),
      getServerConfig: () => ({ serverId: SERVER_ID, senderCertPublicKey: bytesToBase64(certPub) }),
      getLocalIdentity: async () => ({ userId: BOB_U, deviceId: BOB_D, identityPublicKey: bobPub, identityPrivateKey: bobPriv }),
      lookupVerifiedDevice: async () => ({ active: false, identityKey: alicePub }),
      clock: () => now,
    });
    await expect(removedBob.unsealInboundEnvelope({
      id: "g-2", senderDeviceId: "", senderUserId: "", messageType: 0, groupId: "grp-1",
      ciphertextBase64: sent[0].sealed[1].sealedBase64, createdAt: new Date(now).toISOString(), sealed: true,
    })).rejects.toThrow(SealedSenderError);
  });

  it("ensureRegistered skips while PENDING and treats 403 DEVICE_PENDING as a benign no-op (SEC-26)", async () => {
    const updateDeliveryAccess = vi.fn(async () => undefined);
    const pendingSvc = new SealedSenderService({
      api: { updateDeliveryAccess } as never,
      store: new InMemorySealedSenderStore(),
      getServerConfig: () => ({ serverId: SERVER_ID, senderCertPublicKey: bytesToBase64(new Uint8Array(32)) }),
      getLocalIdentity: async () => null,
      lookupVerifiedDevice: async () => null,
      isDevicePending: async () => true,
    });
    await expect(pendingSvc.ensureRegistered()).resolves.toBeUndefined();
    expect(updateDeliveryAccess).not.toHaveBeenCalled();

    const { ApiError } = await import("@/lib/api/api-client");
    const updateThrowsPending = vi.fn(async () => {
      throw new ApiError("DEVICE_PENDING: this device is pending until it is activated", 403);
    });
    const skewedSvc = new SealedSenderService({
      api: { updateDeliveryAccess: updateThrowsPending } as never,
      store: new InMemorySealedSenderStore(),
      getServerConfig: () => ({ serverId: SERVER_ID, senderCertPublicKey: bytesToBase64(new Uint8Array(32)) }),
      getLocalIdentity: async () => null,
      lookupVerifiedDevice: async () => null,
      isDevicePending: async () => false,
    });
    await expect(skewedSvc.ensureRegistered()).resolves.toBeUndefined();
    expect(updateThrowsPending).toHaveBeenCalledTimes(1);
  });

  it("ensureRegistered returns quietly on DbLockedError and resetMemory clears caches (SEC-32)", async () => {
    const { DbLockedError } = await import("@/lib/db/db-errors");
    const updateDeliveryAccess = vi.fn(async () => undefined);
    const lockedStore = new InMemorySealedSenderStore();
    vi.spyOn(lockedStore, "getOwnDeliveryKey").mockRejectedValue(new DbLockedError("DB_LOCKED"));
    const lockedSvc = new SealedSenderService({
      api: { updateDeliveryAccess } as never,
      store: lockedStore,
      getServerConfig: () => ({ serverId: SERVER_ID, senderCertPublicKey: bytesToBase64(new Uint8Array(32)) }),
      getLocalIdentity: async () => null,
      lookupVerifiedDevice: async () => null,
      isDevicePending: async () => false,
    });
    await expect(lockedSvc.ensureRegistered()).resolves.toBeUndefined();
    expect(updateDeliveryAccess).not.toHaveBeenCalled();

    const getUserCapabilities = vi.fn(async () => []);
    const cacheSvc = new SealedSenderService({
      api: { getUserCapabilities } as never,
      store: new InMemorySealedSenderStore(),
      getServerConfig: () => ({ serverId: SERVER_ID, senderCertPublicKey: bytesToBase64(new Uint8Array(32)) }),
      getLocalIdentity: async () => null,
      lookupVerifiedDevice: async () => null,
    });
    cacheSvc.resetMemory();
    await cacheSvc.trySealForDevice(BOB_U, BOB_D, 2, new Uint8Array([1, 2, 3]));
    expect(getUserCapabilities).toHaveBeenCalledTimes(1);
    cacheSvc.resetMemory();
    await cacheSvc.trySealForDevice(BOB_U, BOB_D, 2, new Uint8Array([1, 2, 3]));
    expect(getUserCapabilities).toHaveBeenCalledTimes(2);
  });
});