/**
 * Audit v9 Crypto Guard (SEC-100): prevents AES-256-GCM nonce reuse on attachment re-upload.
 *  1. chunkNonce derives distinct 12-byte nonces for distinct attachmentIds even with identical
 *     noncePrefix and chunkIndex.
 *  2. Both reuploadFromCachedCiphertext and remintAnonymousUploadFromDurable generate fresh
 *     mediaKey and noncePrefix values distinct from the source attachment and never reuse (key, nonce).
 */
import { describe, expect, it, vi } from "vitest";

import { ApiError } from "@/lib/api/api-client";
import type { AttachmentsApi } from "@/lib/api/attachments-api";
import type { SealedSenderApi } from "@/lib/api/sealed-sender-api";
import { base64UrlToBytes, bytesToBase64Url } from "@/lib/crypto/encoding";
import {
  chunkNonce,
  decryptChunk,
  encryptChunk,
  generateMediaKey,
  generateNoncePrefix,
  MediaAeadError,
} from "@/lib/crypto/media-aead";
import { packCipherChunks, unpackCipherChunks } from "@/lib/media/media-pack";
import type { MediaPlaybackVault } from "@/lib/media/media-playback-vault";
import { MediaTransferService } from "@/lib/media/media-transfer";
import type { MediaPayload } from "@/lib/protocol/payload";
import {
  MemoryAttachmentStore,
  MemoryConversationStore,
  MemoryIdentityStore,
  MemoryMessageStore,
} from "@/lib/test/memory-stores";

describe("SEC-100 guard: media AES-256-GCM nonce uniqueness", () => {
  it("binds attachmentId into chunkNonce so distinct attachments never share a nonce", () => {
    const prefix = generateNoncePrefix();
    const n1 = chunkNonce(prefix, 0, "att-one");
    const n2 = chunkNonce(prefix, 0, "att-two");
    const n1Again = chunkNonce(prefix, 0, "att-one");
    expect(n1.byteLength).toBe(12);
    expect(n2.byteLength).toBe(12);
    expect(n1).toEqual(n1Again);
    expect(Buffer.from(n1).toString("hex")).not.toBe(Buffer.from(n2).toString("hex"));

    const key = generateMediaKey();
    const plain = new TextEncoder().encode("identical-plaintext-block");
    const ct1 = encryptChunk({
      key,
      noncePrefix: prefix,
      attachmentId: "att-one",
      chunkIndex: 0,
      chunkCount: 1,
      plaintextSize: plain.byteLength,
      plaintext: plain,
    });
    const ct2 = encryptChunk({
      key,
      noncePrefix: prefix,
      attachmentId: "att-two",
      chunkIndex: 0,
      chunkCount: 1,
      plaintextSize: plain.byteLength,
      plaintext: plain,
    });
    expect(ct1).not.toEqual(ct2);
    expect(() =>
      decryptChunk({
        key,
        noncePrefix: prefix,
        attachmentId: "att-one",
        chunkIndex: 0,
        chunkCount: 1,
        plaintextSize: plain.byteLength,
        ciphertext: ct2,
      }),
    ).toThrow(MediaAeadError);
  });

  it("reuploadFromCachedCiphertext generates a brand-new mediaKey and noncePrefix", async () => {
    const oldKey = generateMediaKey();
    const oldPrefix = generateNoncePrefix();
    const oldId = "att-reup-old";
    const newId = "att-reup-new";
    const plain = new TextEncoder().encode("secret-reupload-payload-1234");
    const oldCt = encryptChunk({
      key: oldKey,
      noncePrefix: oldPrefix,
      attachmentId: oldId,
      chunkIndex: 0,
      chunkCount: 1,
      plaintextSize: plain.byteLength,
      plaintext: plain,
    });
    const packedOld = packCipherChunks([oldCt]);
    const uploaded: Uint8Array[] = [];
    const attachmentsApi = {
      create: vi.fn(async () => ({
        attachmentId: newId,
        chunkSizeBytes: 65536,
        chunkCount: 1,
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      })),
      putChunk: vi.fn(async (_id: string, _i: number, bytes: Uint8Array) => {
        uploaded.push(bytes.slice());
      }),
      complete: vi.fn(async () => undefined),
    } as unknown as AttachmentsApi;

    const svc = new MediaTransferService(
      attachmentsApi,
      new MemoryMessageStore(),
      new MemoryAttachmentStore(),
      new MemoryConversationStore(),
      new MemoryIdentityStore(),
      async () => ({ envelopeId: "env-1" }),
    );
    const descriptor: MediaPayload = {
      v: 1,
      t: "media",
      kind: "file",
      attachmentId: oldId,
      algorithm: "A256GCM-CHUNKED-V1",
      size: plain.byteLength,
      chunkSize: 65536,
      chunkCount: 1,
      mimeType: "application/octet-stream",
      key: bytesToBase64Url(oldKey),
      noncePrefix: bytesToBase64Url(oldPrefix),
      clientMessageId: "cid-1",
    };
    const next = await svc.reuploadFromCachedCiphertext({
      conversation: {
        id: "conv-1",
        peerUserId: "peer-1",
        peerUsername: "peer1",
        peerDeviceId: "dev-1",
        lastMessagePreview: "",
        lastMessageAt: 0,
        unreadCount: 0,
      },
      clientMessageId: "cid-1",
      descriptor,
      ciphertext: packedOld,
    });
    expect(next.attachmentId).toBe(newId);
    expect(next.key).not.toBe(descriptor.key);
    expect(next.noncePrefix).not.toBe(descriptor.noncePrefix);
    const newKey = base64UrlToBytes(next.key);
    const newPrefix = base64UrlToBytes(next.noncePrefix);
    expect(chunkNonce(newPrefix, 0, newId)).not.toEqual(chunkNonce(oldPrefix, 0, oldId));
    expect(uploaded).toHaveLength(1);
    const decrypted = decryptChunk({
      key: newKey,
      noncePrefix: newPrefix,
      attachmentId: newId,
      chunkIndex: 0,
      chunkCount: 1,
      plaintextSize: plain.byteLength,
      ciphertext: uploaded[0]!,
    });
    expect(decrypted).toEqual(plain);
  });

  it("remintAnonymousUploadFromDurable generates a brand-new mediaKey and noncePrefix", async () => {
    const oldKey = generateMediaKey();
    const oldPrefix = generateNoncePrefix();
    const oldId = "att-remint-old";
    const newId = "att-remint-new";
    const plain = new TextEncoder().encode("secret-remint-payload-5678");
    const oldCt = packCipherChunks([
      encryptChunk({
        key: oldKey,
        noncePrefix: oldPrefix,
        attachmentId: oldId,
        chunkIndex: 0,
        chunkCount: 1,
        plaintextSize: plain.byteLength,
        plaintext: plain,
      }),
    ]);
    const blobs = new Map<string, Uint8Array>([["file:///vault/old.genc", oldCt]]);
    const msgStore = new MemoryMessageStore();
    const attStore = new MemoryAttachmentStore();
    const convStore = new MemoryConversationStore();
    const idStore = new MemoryIdentityStore();
    convStore.conversations.set("c1", {
      id: "c1",
      peerUserId: "p1",
      peerUsername: "p1",
      peerDeviceId: "pd1",
      lastMessagePreview: "",
      lastMessageAt: 0,
      unreadCount: 0,
    });
    await msgStore.insert({
      id: "m1",
      clientId: "cid-m1",
      conversationId: "c1",
      direction: "outgoing",
      kind: "file",
      plaintext: "[File]",
      senderDeviceId: "my-dev",
      attachmentId: oldId,
      status: "waiting_for_peer_key",
      createdAt: 1,
    });
    await attStore.upsert({
      attachmentId: oldId,
      messageId: "m1",
      kind: "file",
      mimeType: "application/octet-stream",
      plainSizeBytes: plain.byteLength,
      chunkSize: 65536,
      chunkCount: 1,
      mediaKey: oldKey,
      noncePrefix: oldPrefix,
      localUri: "file:///vault/old.genc",
      atRestEncrypted: true,
      transferState: "pending",
      uploadedChunks: [],
      downloadedChunks: [],
      createdAt: 1,
      updatedAt: 1,
      anonymousUploadToken: "expired-tok",
    });
    const vault = {
      readDurablePacked: async (uri: string) => blobs.get(uri)!,
      persistPackedCipher: async (id: string, bytes: Uint8Array) => {
        const u = "file:///vault/" + id + ".genc";
        blobs.set(u, bytes);
        return u;
      },
      scrubPlaintextSource: async () => undefined,
      deleteAttachmentFiles: async (row: { localUri?: string }) => {
        if (row.localUri) blobs.delete(row.localUri);
        return 1;
      },
    } as unknown as MediaPlaybackVault;
    const sealedApi = {
      issueAttachmentUploadToken: vi.fn(async () => ({
        uploadTokenBase64: "fresh",
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      })),
      createAnonymousAttachment: vi.fn(async () => ({
        attachmentId: newId,
        chunkSizeBytes: 65536,
        chunkCount: 1,
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      })),
      getAnonymousAttachmentStatus: vi.fn(async () => {
        throw new ApiError("INVALID_UPLOAD_TOKEN", 401);
      }),
      putAnonymousAttachmentChunk: vi.fn(async () => undefined),
      completeAnonymousAttachment: vi.fn(async () => undefined),
      deleteAnonymousAttachment: vi.fn(async () => undefined),
    } as unknown as SealedSenderApi;
    const svc = new MediaTransferService(
      {} as AttachmentsApi,
      msgStore,
      attStore,
      convStore,
      idStore,
      async () => ({ envelopeId: "env-remint" }),
      undefined,
      { mediaVault: vault },
    );
    svc.setSealedSender(sealedApi, () => true);
    await svc.resumeInterrupted();
    const updated = await attStore.get(newId);
    expect(updated).not.toBeNull();
    expect(updated!.mediaKey).not.toEqual(oldKey);
    expect(updated!.noncePrefix).not.toEqual(oldPrefix);
    const newPacked = blobs.get("file:///vault/" + newId + ".genc")!;
    const chunks = unpackCipherChunks(newPacked, 1);
    const decrypted = decryptChunk({
      key: updated!.mediaKey,
      noncePrefix: updated!.noncePrefix,
      attachmentId: newId,
      chunkIndex: 0,
      chunkCount: 1,
      plaintextSize: plain.byteLength,
      ciphertext: chunks[0]!,
    });
    expect(decrypted).toEqual(plain);
  });
});
