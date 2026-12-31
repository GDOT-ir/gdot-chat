/**
 * Round 6 Part 6a — Sealed Sender + Anonymous Attachment Uploader Protection (server E2E).
 * Tests real .NET API + Postgres + client crypto (gdot/sender-cert/v1 & gdot/sealed-sender/v1).
 */
import { describe, expect, it } from "vitest";
import { randomBytes } from "@noble/hashes/utils.js";

import { SealedSenderApi } from "@/lib/api/sealed-sender-api";
import { generateProfileDownloadToken, hashProfileDownloadToken } from "@/lib/crypto/profile-photo-crypto";
import { bytesToBase64 } from "@/lib/crypto/encoding";
import { SealedSenderError } from "@/lib/crypto/sealed-sender";
import { InMemorySealedSenderStore, SealedSenderService } from "@/lib/session/sealed-sender-service";
import { newMikUser } from "@/lib/test/server-e2e/mik-phone";

const API_BASE = (process.env.EXPO_PUBLIC_API_URL || "http://127.0.0.1:5066/v1").replace(/\/v1\/?$/, "");

async function fetchServerInfo() {
  const res = await fetch(API_BASE + "/v1/server/info", { headers: { "X-Gdot-Client": "1.0.0" } });
  expect(res.status).toBe(200);
  return (await res.json()) as {
    serverId: string;
    sealedSender: boolean;
    senderCertPublicKey: string | null;
  };
}

describe("Round 6a Sealed Sender & Anonymous Attachments (server E2E)", () => {
  it("delivers sealed 1:1 envelopes with null wire sender and resists hostile relabeling", async () => {
    const info = await fetchServerInfo();
    expect(info.sealedSender).toBe(true);
    expect(info.senderCertPublicKey).toBeTruthy();

    const alice = await newMikUser("r6a_alice");
    const bob = await newMikUser("r6a_bob");
    try {
      const aliceId = { userId: alice.stack.userId, deviceId: alice.phone.deviceId, identityKeyPublic: alice.phone.identityKey };
      const alicePriv = (await alice.phone.cryptoKeyStore.getIdentityPrivateKey())!;
      const bobId = { userId: bob.stack.userId, deviceId: bob.phone.deviceId, identityKeyPublic: bob.phone.identityKey };
      const bobPriv = (await bob.phone.cryptoKeyStore.getIdentityPrivateKey())!;

      const aliceSealed = new SealedSenderService({
        api: new SealedSenderApi(alice.stack.apiClient),
        store: new InMemorySealedSenderStore(),
        getServerConfig: () => ({ serverId: info.serverId, senderCertPublicKey: info.senderCertPublicKey }),
        getLocalIdentity: async () => ({
          userId: aliceId.userId, deviceId: aliceId.deviceId,
          identityPublicKey: aliceId.identityKeyPublic, identityPrivateKey: alicePriv,
        }),
        lookupVerifiedDevice: async (u, d) => {
          if (u === bobId.userId && d === bobId.deviceId) return { active: true, identityKey: bobId.identityKeyPublic };
          return null;
        },
      });

      const bobSealed = new SealedSenderService({
        api: new SealedSenderApi(bob.stack.apiClient),
        store: new InMemorySealedSenderStore(),
        getServerConfig: () => ({ serverId: info.serverId, senderCertPublicKey: info.senderCertPublicKey }),
        getLocalIdentity: async () => ({
          userId: bobId.userId, deviceId: bobId.deviceId,
          identityPublicKey: bobId.identityKeyPublic, identityPrivateKey: bobPriv,
        }),
        lookupVerifiedDevice: async (u, d) => {
          if (u === aliceId.userId && d === aliceId.deviceId) return { active: true, identityKey: aliceId.identityKeyPublic };
          return null;
        },
      });

      await aliceSealed.ensureRegistered();
      await bobSealed.ensureRegistered();

      // Share Bob delivery access key with Alice (simulating E2EE exchange).
      const bobDeliveryKey = await bobSealed.getOwnDeliveryKeyBase64();
      await aliceSealed.rememberPeerDeliveryKey(bobId.deviceId, bobDeliveryKey);

      const innerCiphertext = bytesToBase64(new TextEncoder().encode("real-signal-ciphertext-e2e"));
      const sent = await aliceSealed.trySendSealedMessage({
        recipientUserId: bobId.userId,
        recipientDeviceId: bobId.deviceId,
        messageType: 3,
        ciphertextBase64: innerCiphertext,
      });
      expect(sent).not.toBeNull();

      // Fetch raw pending envelope from server to verify null sender on the wire.
      const pending = await bob.stack.messagesApi.getPending(20);
      const sealedEnv = pending.find((e) => e.id === sent!.envelopeId);
      expect(sealedEnv).toBeDefined();
      expect(sealedEnv!.sealed).toBe(true);
      expect(sealedEnv!.messageType).toBe(0);
      expect(sealedEnv!.senderDeviceId).toBeNull();
      expect(sealedEnv!.senderUserId).toBeNull();

      // Hostile-server relabeling check: even if wire claims a fake sender, cert authenticates Alice.
      const spoofedWire = { ...sealedEnv!, senderUserId: "00000000-0000-4000-8000-000000000000", senderDeviceId: "00000000-0000-4000-8000-000000000001" };
      const opened = await bobSealed.unsealInboundEnvelope(spoofedWire);
      expect(opened.isOwnGroupEcho).toBe(false);
      expect(opened.envelope.senderUserId).toBe(aliceId.userId);
      expect(opened.envelope.senderDeviceId).toBe(aliceId.deviceId);
      expect(opened.envelope.messageType).toBe(3);
      expect(opened.envelope.ciphertextBase64).toBe(innerCiphertext);

      // Tampering with the sealed ciphertext must be rejected.
      const tampered = { ...sealedEnv!, ciphertextBase64: bytesToBase64(randomBytes(256)) };
      await expect(bobSealed.unsealInboundEnvelope(tampered)).rejects.toThrow(SealedSenderError);

      await bob.stack.messagesApi.ack(sealedEnv!.id);
    } finally {
      await alice.stack.syncService.stop();
      await bob.stack.syncService.stop();
    }
  });

  it("uploads an attachment anonymously with a one-time token and lets recipient download it", async () => {
    const alice = await newMikUser("r6a_att_a");
    const bob = await newMikUser("r6a_att_b");
    try {
      const bobId = { userId: bob.stack.userId, deviceId: bob.phone.deviceId };
      const sealedApi = new SealedSenderApi(alice.stack.apiClient);
      const plainSize = 512;
      const { uploadTokenBase64 } = await sealedApi.issueAttachmentUploadToken({
        recipientUserId: bobId.userId,
        sizeBytes: plainSize,
      });
      const dlToken = generateProfileDownloadToken();
      const dlHash = hashProfileDownloadToken(dlToken);
      const created = await sealedApi.createAnonymousAttachment(uploadTokenBase64, { recipientUserId: bobId.userId, sizeBytes: plainSize }, dlHash);
      const chunk = randomBytes(plainSize + 16);
      await sealedApi.putAnonymousAttachmentChunk(uploadTokenBase64, created.attachmentId, 0, chunk);
      await sealedApi.completeAnonymousAttachment(uploadTokenBase64, created.attachmentId);

      // Bob downloads chunk 0 normally.
      const downloaded = await bob.stack.attachmentsApi.getAnonymousChunk(created.attachmentId, 0, dlToken);
      expect(downloaded).toEqual(chunk);
    } finally {
      await alice.stack.syncService.stop();
      await bob.stack.syncService.stop();
    }
  });
});
