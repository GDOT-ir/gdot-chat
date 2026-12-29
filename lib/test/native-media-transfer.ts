import { randomUUID } from "node:crypto";

import type { AttachmentsApi } from "@/lib/api/attachments-api";
import { decryptChunk } from "@/lib/crypto/media-aead";
import { createOutputFile, openExistingFile } from "@/lib/media/chunk-file.native";
import type { MediaPlaybackVault } from "@/lib/media/media-playback-vault";
import { MediaTransferService } from "@/lib/media/media-transfer";
import { parseSignalPlaintext, type MediaPayload } from "@/lib/protocol/payload";

import { MemoryAttachmentStore, MemoryConversationStore, MemoryIdentityStore, MemoryMessageStore } from "./memory-stores";

export const TRANSFER_CHUNK_SIZE = 256;

export async function nativeTransferRig(opts: { group?: boolean; id?: string; vault?: MediaPlaybackVault } = {}) {
  const group = !!opts.group;
  const conversationId = opts.id ?? randomUUID();
  const peerUserId = randomUUID();
  const creates: Record<string, unknown>[] = [];
  const chunks = new Map<string, Map<number, Uint8Array>>();
  const attempts: { id: string; index: number; bytes: Uint8Array }[] = [];
  const signals: { target: string; payload: MediaPayload }[] = [];
  const completed: string[] = [];
  let interruptIndex: number | null = null;
  const sizes = new Map<string, number>();

  const api = {
    create: async (body: { sizeBytes: number }) => {
      const id = randomUUID();
      creates.push({ ...body });
      sizes.set(id, body.sizeBytes);
      chunks.set(id, new Map());
      return {
        attachmentId: id,
        chunkSizeBytes: TRANSFER_CHUNK_SIZE,
        chunkCount: Math.ceil(body.sizeBytes / TRANSFER_CHUNK_SIZE),
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      };
    },
    putChunk: async (id: string, index: number, bytes: Uint8Array) => {
      attempts.push({ id, index, bytes: new Uint8Array(bytes) });
      if (interruptIndex === index) {
        interruptIndex = null;
        throw new Error("Interrupted upload");
      }
      chunks.get(id)!.set(index, new Uint8Array(bytes));
    },
    complete: async (id: string) => {
      completed.push(id);
    },
    getStatus: async (id: string) => ({
      attachmentId: id,
      sizeBytes: sizes.get(id) ?? 0,
      chunkSizeBytes: TRANSFER_CHUNK_SIZE,
      chunkCount: Math.ceil((sizes.get(id) ?? 0) / TRANSFER_CHUNK_SIZE),
      uploadedChunks: [...(chunks.get(id)?.keys() ?? [])],
      status: "uploading",
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    }),
    getChunk: async (id: string, index: number) => chunks.get(id)!.get(index)!,
    downloadComplete: async () => undefined,
    delete: async () => undefined,
  } as unknown as AttachmentsApi;

  const identity = new MemoryIdentityStore();
  identity.local = {
    userId: randomUUID(),
    deviceId: randomUUID(),
    username: "me",
    registrationId: 1,
    identityKeyPublic: new Uint8Array(32),
  };
  const conversations = new MemoryConversationStore();
  if (!group) {
    await conversations.upsert({
      id: conversationId,
      peerUserId,
      peerUsername: "peer",
      peerDeviceId: randomUUID(),
      lastMessagePreview: "",
      lastMessageAt: 0,
      unreadCount: 0,
    });
  }
  const messages = new MemoryMessageStore();
  const attachments = new MemoryAttachmentStore();

  function record(target: string, plaintext: string) {
    const parsed = parseSignalPlaintext(plaintext);
    if (parsed.kind !== "media") throw new Error("Expected a media descriptor");
    signals.push({ target, payload: parsed.payload });
  }

  const media = new MediaTransferService(
    api,
    messages,
    attachments,
    conversations,
    identity,
    async (conversation, plaintext) => {
      record(conversation.id, plaintext);
      return { envelopeId: randomUUID() };
    },
    { openExistingFile, createOutputFile },
    {
      mediaVault: opts.vault,
      sendGroupPlaintext: async (groupId, plaintext) => {
        record(groupId, plaintext);
        return { envelopeIds: [randomUUID()] };
      },
    },
  );

  async function send(uri: string, kind: "video" | "voice" | "image" = "video", mimeType = "video/mp4") {
    await media.sendOutgoingMedia({
      conversationId,
      uri,
      kind,
      mimeType,
      ...(kind !== "image" ? { durationMs: 400 } : {}),
      ...(group ? { groupId: conversationId } : {}),
    });
  }

  function decrypt(index = 0): Uint8Array {
    const p = signals[index]?.payload;
    if (!p) throw new Error("No media was sent");
    const out: Uint8Array[] = [];
    for (let i = 0; i < p.chunkCount; i++) {
      out.push(decryptChunk({
        key: new Uint8Array(Buffer.from(p.key, "base64url")),
        noncePrefix: new Uint8Array(Buffer.from(p.noncePrefix, "base64url")),
        attachmentId: p.attachmentId,
        chunkIndex: i,
        chunkCount: p.chunkCount,
        plaintextSize: p.size,
        ciphertext: chunks.get(p.attachmentId)!.get(i)!,
      }));
    }
    return new Uint8Array(Buffer.concat(out));
  }

  function uploadedChunkCount(): number {
    return [...chunks.values()].reduce((n, c) => n + c.size, 0);
  }

  return {
    media, api, messages, attachments, creates, chunks, attempts, signals, completed,
    conversationId, peerUserId, send, decrypt, uploadedChunkCount,
    interruptAt: (index: number) => {
      interruptIndex = index;
    },
  };
}
