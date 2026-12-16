/**
 * Server E2E (BUG-04): 1:1 media is not tied to one device. Alice sends a voice note to Bob;
 * Bob's phone AND tablet (and Alice's own tablet) download it from the real API and decrypt it.
 * The relay keeps the blob until every device of Bob AND (Phase 3 round 1) every other device of
 * Alice that existed at send time is done, then deletes it. A stranger can never read it. Every test registers its own fresh accounts.
 * Group media uses the same per-device tracking (group-security.server-e2e.test.ts).
 * Run with: npm run test:server-e2e
 */
import { describe, expect, it } from "vitest";

import { base64UrlToBytes } from "@/lib/crypto/encoding";
import { decryptFixedSlotCipherToPlaintext } from "@/lib/media/media-at-rest";
import { MediaTransferService } from "@/lib/media/media-transfer";
import { MemoryRandomAccessFile } from "@/lib/media/random-access-file";
import { parseSignalPlaintext, type MediaPayload } from "@/lib/protocol/payload";
import { createClientStack, type ClientStack } from "@/lib/test/server-e2e/client-stack";
import { cleanRecording } from "@/lib/test/media-fixtures";
import {
  MemoryAttachmentStore,
  MemoryConversationStore,
  MemoryIdentityStore,
  MemoryMessageStore,
} from "@/lib/test/memory-stores";

const T = 180_000;

async function mediaFor(stack: ClientStack, peer: ClientStack, file: Uint8Array | null) {
  const conversations = new MemoryConversationStore();
  const conversationId = crypto.randomUUID();
  await conversations.upsert({
    id: conversationId,
    peerUserId: peer.userId,
    peerUsername: peer.username,
    peerDeviceId: peer.deviceId,
    lastMessagePreview: "",
    lastMessageAt: 0,
    unreadCount: 0,
  });
  const identity = new MemoryIdentityStore();
  identity.local = {
    userId: stack.userId,
    deviceId: stack.deviceId,
    username: stack.username,
    registrationId: 1,
    identityKeyPublic: new Uint8Array(32),
  };
  const attachments = new MemoryAttachmentStore();
  const sent: string[] = [];
  let out: MemoryRandomAccessFile | null = null;
  const service = new MediaTransferService(
    stack.attachmentsApi,
    new MemoryMessageStore(),
    attachments,
    conversations,
    identity,
    async (_c, plaintext) => {
      sent.push(plaintext);
      return { envelopeId: crypto.randomUUID() };
    },
    {
      openExistingFile: async () => {
        if (!file) throw new Error("download only");
        return new MemoryRandomAccessFile(file);
      },
      createOutputFile: async (_id, _e, size) => {
        out = new MemoryRandomAccessFile(new Uint8Array(size));
        return { file: out, uri: `mem://${stack.label}` };
      },
    },
  );
  return {
    service,
    conversationId,
    conversations,
    attachments,
    sent,
    output: () => out,
  };
}

/** One device receives the descriptor (as the inbound pipeline would), downloads and decrypts. */
async function receiveOnDevice(stack: ClientStack, sender: ClientStack, payload: MediaPayload) {
  const m = await mediaFor(stack, sender, null);
  await m.service.ingestIncomingMedia({
    conversation: (await m.conversations.getById(m.conversationId))!,
    payload,
    senderDeviceId: sender.deviceId,
    serverEnvelopeId: crypto.randomUUID(),
    createdAt: Date.now(),
    messageType: 2,
  });
  await m.service.downloadAttachment(payload.attachmentId);
  const row = await m.attachments.get(payload.attachmentId);
  expect(row?.atRestEncrypted).toBe(true);
  return decryptFixedSlotCipherToPlaintext({
    key: base64UrlToBytes(payload.key),
    noncePrefix: base64UrlToBytes(payload.noncePrefix),
    attachmentId: payload.attachmentId,
    plainSize: payload.size,
    chunkSize: payload.chunkSize,
    chunkCount: payload.chunkCount,
    fileBytes: m.output()!.bytes(),
  });
}

describe("server-e2e: 1:1 media on every device (BUG-04)", () => {
  it(
    "the contact's phone and tablet and the sender's tablet all decrypt it; deleted when all of them are done",
    async () => {
      const alice = await createClientStack("m-alice");
      const aliceTablet = await createClientStack("m-alice-tab", { linkFrom: alice });
      const bob = await createClientStack("m-bob");
      const bobTablet = await createClientStack("m-bob-tab", { linkFrom: bob });
      const eve = await createClientStack("m-eve");

      const seed = crypto.getRandomValues(new Uint8Array(1))[0]!;
      const plain = cleanRecording({ totalSize: 70_001, seed: seed + 1 });
      const sender = await mediaFor(alice, bob, plain);
      await sender.service.sendOutgoingMedia({
        conversationId: sender.conversationId,
        uri: "mem://voice",
        kind: "voice",
        mimeType: "audio/mp4",
      });
      expect(sender.sent).toHaveLength(1);
      const parsed = parseSignalPlaintext(sender.sent[0]!);
      if (parsed.kind !== "media") throw new Error("expected a media descriptor");
      const payload = parsed.payload;

      // A stranger cannot read it, and the sending device has no reason to.
      await expect(eve.attachmentsApi.getChunk(payload.attachmentId, 0)).rejects.toMatchObject({ status: 403 });

      // Bob's tablet first: the blob stays for Bob's phone.
      expect([...(await receiveOnDevice(bobTablet, alice, payload))]).toEqual([...plain]);
      expect((await bob.attachmentsApi.getStatus(payload.attachmentId)).status).toBe("ready");

      // Bob's phone: Bob is done, but Alice's tablet (sent-message sync) has not fetched it yet.
      expect([...(await receiveOnDevice(bob, alice, payload))]).toEqual([...plain]);
      expect((await aliceTablet.attachmentsApi.getStatus(payload.attachmentId)).status).toBe("ready");

      // Alice's tablet: last tracked device → the relay deletes the blob.
      expect([...(await receiveOnDevice(aliceTablet, alice, payload))]).toEqual([...plain]);
      await expect(bob.attachmentsApi.getChunk(payload.attachmentId, 0)).rejects.toMatchObject({ status: 404 });
    },
    T,
  );

  it(
    "media to a contact whose only device is the one we know still works (single-device parity)",
    async () => {
      const alice = await createClientStack("m1-alice");
      const bob = await createClientStack("m1-bob");
      const plain = cleanRecording({ kind: "video", totalSize: 2345, seed: 1 + Math.floor(Math.random() * 1000) });
      const sender = await mediaFor(alice, bob, plain);
      await sender.service.sendOutgoingMedia({
        conversationId: sender.conversationId,
        uri: "mem://clip",
        kind: "video",
        mimeType: "video/mp4",
      });
      const parsed = parseSignalPlaintext(sender.sent[0]!);
      if (parsed.kind !== "media") throw new Error("expected a media descriptor");
      expect([...(await receiveOnDevice(bob, alice, parsed.payload))]).toEqual([...plain]);
      await expect(bob.attachmentsApi.getChunk(parsed.payload.attachmentId, 0)).rejects.toMatchObject({ status: 404 });
    },
    T,
  );
});
