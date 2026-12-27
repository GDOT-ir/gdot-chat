/**
 * SEC-92 follow-up: anonymous attachment upload failures (AnonymousAttachmentUploadPendingError)
 * keep the message in waiting_for_peer_key / waiting_for_group_key and attachment in pending,
 * never mark failed, never fall back to identified attachmentsApi endpoints, and retry
 * anonymously with exponential backoff once sealed upload tokens become available.
 */
import { describe, expect, it, vi } from "vitest";

import { deliveryIndicatorForStatus } from "@/components/reactions/delivery-status";
import type { AttachmentsApi } from "@/lib/api/attachments-api";
import type { SealedSenderApi } from "@/lib/api/sealed-sender-api";
import type { Conversation } from "@/lib/db/types";
import { MediaTransferService, type MediaFileAccess } from "@/lib/media/media-transfer";
import { MemoryRandomAccessFile } from "@/lib/media/random-access-file";
import {
  MemoryAttachmentStore,
  MemoryConversationStore,
  MemoryIdentityStore,
  MemoryMessageStore,
} from "@/lib/test/memory-stores";

function makeInMemoryFiles(payload: Uint8Array): MediaFileAccess {
  return {
    openExistingFile: async () => new MemoryRandomAccessFile(payload.slice()),
    createOutputFile: async () => ({
      file: new MemoryRandomAccessFile(new Uint8Array(0)),
      uri: "file:///tmp/out.bin",
    }),
  };
}

async function makeFixture() {
  let now = 1_000_000;
  const clock = () => now;
  const advance = (ms: number) => {
    now += ms;
  };

  const conv: Conversation = {
    id: "conv-1",
    peerUserId: "bob-user",
    peerUsername: "bob",
    peerDeviceId: "bob-dev",
    lastMessagePreview: "",
    lastMessageAt: 0,
    unreadCount: 0,
  };

  const messageStore = new MemoryMessageStore();
  const attachmentStore = new MemoryAttachmentStore();
  const conversationStore = new MemoryConversationStore();
  const identityStore = new MemoryIdentityStore();
  await conversationStore.upsert(conv);
  await identityStore.saveLocalIdentity({
    userId: "alice-user",
    deviceId: "alice-dev",
    username: "alice",
    identityKeyPublic: new Uint8Array(32).fill(1),
    registrationId: 1,
  });

  const identifiedCreate = vi.fn(async () => {
    throw new Error("FORBIDDEN: identified create must never be called when sealed enabled");
  });
  const identifiedPutChunk = vi.fn(async () => {
    throw new Error("FORBIDDEN: identified putChunk must never be called when sealed enabled");
  });
  const identifiedComplete = vi.fn(async () => {
    throw new Error("FORBIDDEN: identified complete must never be called when sealed enabled");
  });

  const attachmentsApi = {
    create: identifiedCreate,
    putChunk: identifiedPutChunk,
    complete: identifiedComplete,
    getStatus: vi.fn(async () => ({ uploadedChunks: [] })),
  } as unknown as AttachmentsApi;

  const issueToken = vi.fn();
  const createAnonymous = vi.fn();
  const putChunkAnonymous = vi.fn(async () => undefined);
  const completeAnonymous = vi.fn(async () => undefined);

  const getAnonymousStatus = vi.fn(async (token: string, attachmentId: string) => ({
    attachmentId,
    sizeBytes: 128,
    chunkSizeBytes: 64 * 1024,
    chunkCount: 1,
    uploadedChunks: [],
    status: "uploading",
    expiresAt: new Date(now + 86_400_000).toISOString(),
  }));

  const sealedApi = {
    issueAttachmentUploadToken: issueToken,
    createAnonymousAttachment: createAnonymous,
    getAnonymousAttachmentStatus: getAnonymousStatus,
    putAnonymousAttachmentChunk: putChunkAnonymous,
    completeAnonymousAttachment: completeAnonymous,
  } as unknown as SealedSenderApi;

  const sendSignal = vi.fn(async () => ({ envelopeId: "env-1" }));
  const sendGroupPlaintext = vi.fn(async () => ({ envelopeIds: ["genv-1"] }));
  const bytes = new Uint8Array(128).fill(7);

  const service = new MediaTransferService(
    attachmentsApi,
    messageStore,
    attachmentStore,
    conversationStore,
    identityStore,
    sendSignal,
    makeInMemoryFiles(bytes),
    {
      clock,
      sendGroupPlaintext,
      sanitizer: async (source) => source,
    },
  );
  service.setSealedSender(sealedApi, () => true);

  return {
    service,
    conv,
    messageStore,
    attachmentStore,
    attachmentsApi,
    identifiedCreate,
    identifiedPutChunk,
    identifiedComplete,
    issueToken,
    createAnonymous,
    putChunkAnonymous,
    completeAnonymous,
    sendSignal,
    sendGroupPlaintext,
    advance,
  };
}

describe("SEC-92 anonymous attachment retry queue", () => {
  it("queues 1:1 attachment in waiting_for_peer_key on anonymous token failure and retries with backoff", async () => {
    const f = await makeFixture();
    f.issueToken.mockRejectedValueOnce(new Error("sealed endpoint 503"));

    await f.service.sendOutgoingMedia({
      conversationId: f.conv.id,
      kind: "file",
      uri: "file:///tmp/secret.bin",
      mimeType: "application/octet-stream",
      allowUnchecked: true,
    });

    const msgs = await f.messageStore.listByConversation(f.conv.id, 50);
    expect(msgs).toHaveLength(1);
    expect(msgs[0]!.status).toBe("waiting_for_peer_key");
    expect(msgs[0]!.attachmentId?.startsWith("local-")).toBe(true);
    expect(deliveryIndicatorForStatus(true, msgs[0]!.status).label).toBe(
      "Waiting for secure delivery",
    );

    const att = await f.attachmentStore.getByMessageId(msgs[0]!.id);
    expect(att?.transferState).toBe("pending");
    expect(f.identifiedCreate).not.toHaveBeenCalled();

    // Before backoff expires (10s), flush does NOT hit the server again.
    f.advance(5_000);
    const early = await f.service.flushWaitingAnonymousUploads();
    expect(early).toEqual({ flushed: 0, waiting: 1 });
    expect(f.issueToken).toHaveBeenCalledTimes(1);

    // Once backoff elapses and anonymous upload succeeds, message sends strictly anonymously.
    f.issueToken.mockResolvedValueOnce({ uploadTokenBase64: "tok-1" });
    f.createAnonymous.mockResolvedValueOnce({
      attachmentId: "srv-att-1",
      chunkSizeBytes: 65536,
      chunkCount: 1,
    });
    f.advance(6_000);
    const flushed = await f.service.flushWaitingAnonymousUploads();
    expect(flushed).toEqual({ flushed: 1, waiting: 0 });

    expect(f.identifiedCreate).not.toHaveBeenCalled();
    expect(f.identifiedPutChunk).not.toHaveBeenCalled();
    expect(f.identifiedComplete).not.toHaveBeenCalled();
    expect(f.putChunkAnonymous).toHaveBeenCalledTimes(1);
    expect(f.completeAnonymous).toHaveBeenCalledTimes(1);
    expect(f.attachmentsApi.getStatus).not.toHaveBeenCalled();
    expect(f.sendSignal).toHaveBeenCalledTimes(1);

    const afterMsg = await f.messageStore.getById(msgs[0]!.id);
    expect(afterMsg?.attachmentId).toBe("srv-att-1");
    expect(afterMsg?.status).toBe("sent");
    expect(await f.attachmentStore.get(msgs[0]!.attachmentId!)).toBeNull();
  });

  it("queues group attachment in waiting_for_group_key and never calls identified endpoints", async () => {
    const f = await makeFixture();
    f.issueToken.mockRejectedValueOnce(new Error("token unavailable"));

    await f.service.sendOutgoingMedia({
      conversationId: "grp-1",
      groupId: "grp-1",
      kind: "file",
      uri: "file:///tmp/group.bin",
      mimeType: "application/octet-stream",
      allowUnchecked: true,
    });

    const msgs = await f.messageStore.listByConversation("grp-1", 50);
    expect(msgs).toHaveLength(1);
    expect(msgs[0]!.status).toBe("waiting_for_group_key");
    const att = await f.attachmentStore.getByMessageId(msgs[0]!.id);
    expect(att?.transferState).toBe("pending");
    expect(att?.groupId).toBe("grp-1");
    expect(f.identifiedCreate).not.toHaveBeenCalled();

    f.issueToken.mockResolvedValueOnce({ uploadTokenBase64: "gtok-1" });
    f.createAnonymous.mockResolvedValueOnce({
      attachmentId: "srv-gatt-1",
      chunkSizeBytes: 65536,
      chunkCount: 1,
    });
    const res = await f.service.flushWaitingAnonymousUploads(true);
    expect(res).toEqual({ flushed: 1, waiting: 0 });
    expect(f.sendGroupPlaintext).toHaveBeenCalledTimes(1);
    expect(f.identifiedCreate).not.toHaveBeenCalled();
  });

  it("keeps attachment pending when putChunkAnonymous fails with missing upload token", async () => {
    const f = await makeFixture();
    f.issueToken.mockResolvedValueOnce({ uploadTokenBase64: "" });
    f.createAnonymous.mockResolvedValueOnce({
      attachmentId: "srv-att-notok",
      chunkSizeBytes: 65536,
      chunkCount: 1,
    });

    await f.service.sendOutgoingMedia({
      conversationId: f.conv.id,
      kind: "file",
      uri: "file:///tmp/secret2.bin",
      mimeType: "application/octet-stream",
      allowUnchecked: true,
    });

    const msgs = await f.messageStore.listByConversation(f.conv.id, 50);
    expect(msgs[0]!.status).toBe("waiting_for_peer_key");
    const att = await f.attachmentStore.getByMessageId(msgs[0]!.id);
    expect(att?.transferState).toBe("pending");
    expect(f.identifiedPutChunk).not.toHaveBeenCalled();
    expect(f.identifiedComplete).not.toHaveBeenCalled();
  });
});
