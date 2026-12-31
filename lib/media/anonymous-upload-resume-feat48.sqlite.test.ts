/**
 * FEAT-48: Durable anonymous upload tokens across app restarts (SQLCipher migration 045),
 * outgoing "pending" rows resume via resumeOutgoing (never download_failed),
 * expired-token re-mint stays strictly anonymous, and reuploadFromCachedCiphertext
 * preserves federated: true.
 */
import { describe, expect, it, vi } from "vitest";

import { ApiError } from "@/lib/api/api-client";
import type { AttachmentsApi } from "@/lib/api/attachments-api";
import type { SealedSenderApi } from "@/lib/api/sealed-sender-api";
import { decryptChunk, encryptChunk, generateMediaKey, generateNoncePrefix } from "@/lib/crypto/media-aead";
import { bytesToBase64Url } from "@/lib/crypto/encoding";
import { AttachmentStore } from "@/lib/db/attachment-store";
import { ConversationStore } from "@/lib/db/conversation-store";
import { MessageStore } from "@/lib/db/message-store";
import { MigrationRunner } from "@/lib/db/migration-runner";
import type { Conversation, LocalAttachment, LocalMessage } from "@/lib/db/types";
import { packCipherChunks, unpackCipherChunks } from "@/lib/media/media-pack";
import type { MediaPlaybackVault } from "@/lib/media/media-playback-vault";
import { MediaTransferService, type MediaFileAccess } from "@/lib/media/media-transfer";
import { persistOutgoingAtRest } from "@/lib/media/transfer/outgoing";
import type { MediaTransferCtx } from "@/lib/media/transfer/types";
import { MemoryRandomAccessFile } from "@/lib/media/random-access-file";
import type { MediaPayload } from "@/lib/protocol/payload";
import { MemoryIdentityStore } from "@/lib/test/memory-stores";
import { SqliteCliDatabase } from "@/lib/test/sqlite-cli-database";

function makeFiles(bytes: Uint8Array): MediaFileAccess {
  return {
    openExistingFile: async () => new MemoryRandomAccessFile(bytes.slice()),
    createOutputFile: async () => ({
      file: new MemoryRandomAccessFile(new Uint8Array(0)),
      uri: "file:///tmp/out.bin",
    }),
  };
}

function makeFakeVault(blobs: Map<string, Uint8Array>): MediaPlaybackVault {
  return {
    persistOutgoingAtRest: async (attachmentId: string, packed: Uint8Array) => {
      const uri = `file:///vault/${attachmentId}.genc`;
      blobs.set(uri, packed.slice());
      return uri;
    },
    persistPackedCipher: async (attachmentId: string, packed: Uint8Array) => {
      const uri = `file:///vault/${attachmentId}.genc`;
      blobs.set(uri, packed.slice());
      return uri;
    },
    deleteAttachmentFiles: async (row: { localUri?: string }) => {
      if (row.localUri) blobs.delete(row.localUri);
      return 1;
    },
    readDurablePacked: async (uri: string) => {
      const b = blobs.get(uri);
      if (!b) throw new Error(`Missing durable blob: ${uri}`);
      return b.slice();
    },
    scrubPlaintextSource: async () => undefined,
  } as unknown as MediaPlaybackVault;
}

describe("FEAT-48 durable anonymous upload tokens & restart resume", () => {
  it("persists anonymous upload token across SQLite close/reopen, resumes outgoing uploading & pending rows, and clears token on completion", async () => {
    const blobs = new Map<string, Uint8Array>();
    const plaintext = new Uint8Array(128).fill(9);
    const key = new Uint8Array(32).fill(4);
    const noncePrefix = new Uint8Array(8).fill(2);

    const conv: Conversation = {
      id: "conv-1",
      peerUserId: "bob-1",
      peerUsername: "bob",
      peerDeviceId: "bob-dev-1",
      lastMessagePreview: "",
      lastMessageAt: 0,
      unreadCount: 0,
    };

    const db1 = new SqliteCliDatabase();
    try {
      // Phase 1: open DB, run migrations (incl. 045), persist interrupted outgoing "uploading" and "pending" rows.
      await db1.open();
      await new MigrationRunner().runMigrations(db1);
      const convStore1 = new ConversationStore(db1);
      const msgStore1 = new MessageStore(db1);
      const attStore1 = new AttachmentStore(db1);
      await convStore1.upsert(conv);

      const attUploadingId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
      const attPendingId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
      const msgUploading: LocalMessage = {
        id: "msg-up",
        clientId: "cid-up",
        conversationId: conv.id,
        direction: "outgoing",
        kind: "file",
        plaintext: "[File]",
        senderDeviceId: "alice-dev-1",
        attachmentId: attUploadingId,
        status: "pending",
        createdAt: 1000,
      };
      const msgPending: LocalMessage = {
        id: "msg-pend",
        clientId: "cid-pend",
        conversationId: conv.id,
        direction: "outgoing",
        kind: "file",
        plaintext: "[File]",
        senderDeviceId: "alice-dev-1",
        attachmentId: attPendingId,
        status: "waiting_for_peer_key",
        createdAt: 2000,
      };
      await msgStore1.insert(msgUploading);
      await msgStore1.insert(msgPending);

      const cUp = encryptChunk({
        key,
        noncePrefix,
        attachmentId: attUploadingId,
        chunkIndex: 0,
        chunkCount: 1,
        plaintextSize: plaintext.byteLength,
        plaintext,
      });
      const cPend = encryptChunk({
        key,
        noncePrefix,
        attachmentId: attPendingId,
        chunkIndex: 0,
        chunkCount: 1,
        plaintextSize: plaintext.byteLength,
        plaintext,
      });
      blobs.set(`file:///vault/${attUploadingId}.genc`, packCipherChunks([cUp]));
      blobs.set(`file:///vault/${attPendingId}.genc`, packCipherChunks([cPend]));

      const rowUploading: LocalAttachment = {
        attachmentId: attUploadingId,
        messageId: msgUploading.id,
        kind: "file",
        mimeType: "application/octet-stream",
        plainSizeBytes: plaintext.byteLength,
        chunkSize: 65536,
        chunkCount: 1,
        mediaKey: key,
        noncePrefix,
        localUri: `file:///vault/${attUploadingId}.genc`,
        atRestEncrypted: true,
        transferState: "uploading",
        uploadedChunks: [],
        downloadedChunks: [],
        createdAt: 1000,
        updatedAt: 1000,
        anonymousUploadToken: "tok-uploading-restart",
      };
      const rowPending: LocalAttachment = {
        ...rowUploading,
        attachmentId: attPendingId,
        messageId: msgPending.id,
        localUri: `file:///vault/${attPendingId}.genc`,
        transferState: "pending",
        createdAt: 2000,
        updatedAt: 2000,
        anonymousUploadToken: "tok-pending-restart",
      };
      await attStore1.upsert(rowUploading);
      await attStore1.upsert(rowPending);
      await db1.close();

      // Phase 2: reopen DB & create brand-new MediaTransferService (empty in-memory token map!).
      const db2 = db1;
      await db2.open();
      await new MigrationRunner().runMigrations(db2);
      const convStore2 = new ConversationStore(db2);
      const msgStore2 = new MessageStore(db2);
      const attStore2 = new AttachmentStore(db2);
      const idStore = new MemoryIdentityStore();
      await idStore.saveLocalIdentity({
        userId: "alice-1",
        deviceId: "alice-dev-1",
        username: "alice",
        identityKeyPublic: new Uint8Array(32).fill(1),
        registrationId: 1,
      });

      const attachmentsApi = {
        create: vi.fn(async () => { throw new Error("FORBIDDEN identified create"); }),
        putChunk: vi.fn(async () => { throw new Error("FORBIDDEN identified putChunk"); }),
        complete: vi.fn(async () => { throw new Error("FORBIDDEN identified complete"); }),
        getStatus: vi.fn(async () => { throw new Error("FORBIDDEN identified getStatus"); }),
        getAnonymousChunk: vi.fn(async () => { throw new Error("FORBIDDEN downloadAttachment"); }),
      } as unknown as AttachmentsApi;

      const sealedApi = {
        issueAttachmentUploadToken: vi.fn(),
        createAnonymousAttachment: vi.fn(),
        getAnonymousAttachmentStatus: vi.fn(async (_tok: string, id: string) => ({
          attachmentId: id,
          sizeBytes: plaintext.byteLength,
          chunkSizeBytes: 65536,
          chunkCount: 1,
          uploadedChunks: [],
          status: "uploading",
          expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        })),
        putAnonymousAttachmentChunk: vi.fn(async () => undefined),
        completeAnonymousAttachment: vi.fn(async () => undefined),
      } as unknown as SealedSenderApi;

      const svc2 = new MediaTransferService(
        attachmentsApi,
        msgStore2,
        attStore2,
        convStore2,
        idStore,
        vi.fn(async () => ({ envelopeId: "env-resumed" })),
        makeFiles(plaintext),
        { mediaVault: makeFakeVault(blobs) },
      );
      svc2.setSealedSender(sealedApi, () => true);

      await svc2.resumeInterrupted();

      // Both outgoing uploading AND outgoing pending resumed via anonymous endpoints — NEVER downloadAttachment!
      expect(sealedApi.getAnonymousAttachmentStatus).toHaveBeenCalledWith("tok-uploading-restart", attUploadingId);
      expect(sealedApi.getAnonymousAttachmentStatus).toHaveBeenCalledWith("tok-pending-restart", attPendingId);
      expect(sealedApi.putAnonymousAttachmentChunk).toHaveBeenCalledTimes(2);
      expect(sealedApi.completeAnonymousAttachment).toHaveBeenCalledTimes(2);
      expect(attachmentsApi.getStatus).not.toHaveBeenCalled();
      expect(attachmentsApi.getAnonymousChunk).not.toHaveBeenCalled();

      // Persisted tokens cleared on completion; messages never became download_failed!
      expect((await attStore2.get(attUploadingId))?.anonymousUploadToken).toBeUndefined();
      expect((await attStore2.get(attPendingId))?.anonymousUploadToken).toBeUndefined();
      expect((await msgStore2.getById(msgUploading.id))?.status).not.toBe("download_failed");
      expect((await msgStore2.getById(msgPending.id))?.status).not.toBe("download_failed");

    } finally {
      await db1.deleteDatabase();
    }
  });

  it("re-mints a fresh anonymous federated attachment when persisted token expired (401) and preserves federated:true on reupload", async () => {
    const blobs = new Map<string, Uint8Array>();
    const plaintext = new Uint8Array(64).fill(5);
    const key = new Uint8Array(32).fill(7);
    const noncePrefix = new Uint8Array(8).fill(3);

    const fedConv: Conversation = {
      id: "conv-fed",
      peerUserId: "remote-bob",
      peerUsername: "bob@peer.test",
      peerDeviceId: "remote-bob-dev",
      peerServerDomain: "peer.test",
      lastMessagePreview: "",
      lastMessageAt: 0,
      unreadCount: 0,
    };

    const db = new SqliteCliDatabase();
    try {
      await db.open();
      await new MigrationRunner().runMigrations(db);
      const convStore = new ConversationStore(db);
      const msgStore = new MessageStore(db);
      const attStore = new AttachmentStore(db);
      const idStore = new MemoryIdentityStore();
      await idStore.saveLocalIdentity({
        userId: "alice-1",
        deviceId: "alice-dev-1",
        username: "alice",
        identityKeyPublic: new Uint8Array(32).fill(1),
        registrationId: 1,
      });
      await convStore.upsert(fedConv);

      const oldId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
      const newId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
      const reupId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
      await msgStore.insert({
        id: "msg-fed",
        clientId: "cid-fed",
        conversationId: fedConv.id,
        direction: "outgoing",
        kind: "file",
        plaintext: "[File]",
        senderDeviceId: "alice-dev-1",
        attachmentId: oldId,
        status: "waiting_for_peer_key",
        createdAt: 1000,
      });
      const oldCipher = packCipherChunks([
        encryptChunk({
          key,
          noncePrefix,
          attachmentId: oldId,
          chunkIndex: 0,
          chunkCount: 1,
          plaintextSize: plaintext.byteLength,
          plaintext,
        }),
      ]);
      blobs.set(`file:///vault/${oldId}.genc`, oldCipher);
      await attStore.upsert({
        attachmentId: oldId,
        messageId: "msg-fed",
        kind: "file",
        mimeType: "application/octet-stream",
        plainSizeBytes: plaintext.byteLength,
        chunkSize: 65536,
        chunkCount: 1,
        mediaKey: key,
        noncePrefix,
        localUri: `file:///vault/${oldId}.genc`,
        atRestEncrypted: true,
        transferState: "pending",
        uploadedChunks: [],
        downloadedChunks: [],
        createdAt: 1000,
        updatedAt: 1000,
        serverDomain: "home.test",
        anonymousUploadToken: "expired-tok",
      });

      const attachmentsApi = {
        create: vi.fn(async () => { throw new Error("FORBIDDEN identified create"); }),
        putChunk: vi.fn(async () => { throw new Error("FORBIDDEN identified putChunk"); }),
        complete: vi.fn(async () => { throw new Error("FORBIDDEN identified complete"); }),
        getStatus: vi.fn(async () => { throw new Error("FORBIDDEN identified getStatus"); }),
      } as unknown as AttachmentsApi;

      let nextCreatedId = newId;
      const sealedApi = {
        issueAttachmentUploadToken: vi.fn(async () => ({
          uploadTokenBase64: "fresh-tok",
          expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        })),
        createAnonymousAttachment: vi.fn(async () => ({
          attachmentId: nextCreatedId,
          chunkSizeBytes: 65536,
          chunkCount: 1,
          expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
          serverDomain: "home.test",
          federationDownloadToken: "cap-tok-new",
        })),
        getAnonymousAttachmentStatus: vi.fn(async () => {
          throw new ApiError("INVALID_UPLOAD_TOKEN", 401);
        }),
        putAnonymousAttachmentChunk: vi.fn(async () => undefined),
        completeAnonymousAttachment: vi.fn(async () => undefined),
      } as unknown as SealedSenderApi;

      const svc = new MediaTransferService(
        attachmentsApi,
        msgStore,
        attStore,
        convStore,
        idStore,
        vi.fn(async () => ({ envelopeId: "env-fed-remint" })),
        makeFiles(plaintext),
        {
          mediaVault: makeFakeVault(blobs),
          federation: {
            client: { downloadFederatedAttachment: vi.fn() },
            getLocalServerDomain: async () => "home.test",
          },
        },
      );
      svc.setSealedSender(sealedApi, () => true);

      // 1. Expired token triggers anonymous re-mint preserving federated: true
      await svc.resumeInterrupted();
      expect(sealedApi.createAnonymousAttachment).toHaveBeenCalledWith(
        "fresh-tok",
        expect.objectContaining({ federated: true }),
        expect.any(String),
      );
      expect((await attStore.get(newId))?.anonymousUploadToken).toBeUndefined();
      expect(attachmentsApi.create).not.toHaveBeenCalled();

      // 2. reuploadFromCachedCiphertext preserves federated: true
      nextCreatedId = reupId;
      const descriptor: MediaPayload = {
        v: 1,
        t: "media",
        kind: "file",
        attachmentId: oldId,
        algorithm: "A256GCM-CHUNKED-V1",
        size: plaintext.byteLength,
        chunkSize: 65536,
        chunkCount: 1,
        mimeType: "application/octet-stream",
        key: bytesToBase64Url(key),
        noncePrefix: bytesToBase64Url(noncePrefix),
        clientMessageId: "cid-reup",
        serverDomain: "home.test",
        downloadToken: "old-cap",
      };
      const updated = await svc.reuploadFromCachedCiphertext({
        conversation: fedConv,
        clientMessageId: "cid-reup",
        descriptor,
        ciphertext: oldCipher,
      });
      expect(updated.attachmentId).toBe(reupId);
      expect(updated.key).not.toBe(descriptor.key);
      expect(updated.noncePrefix).not.toBe(descriptor.noncePrefix);
      expect(updated.serverDomain).toBe("home.test");
      expect(updated.downloadToken).toBe("cap-tok-new");
      expect(sealedApi.createAnonymousAttachment).toHaveBeenLastCalledWith(
        "fresh-tok",
        expect.objectContaining({ federated: true }),
        expect.any(String),
      );

    } finally {
      await db.deleteDatabase();
    }
  });

  it("FEAT-53: mid-re-mint failure preserves old row without orphaning new row, and chunkCount mismatch re-chunks cleanly", async () => {
    const db = new SqliteCliDatabase();
    await db.open();
    await new MigrationRunner().runMigrations(db);
    try {
      const msgStore = new MessageStore(db);
      const attStore = new AttachmentStore(db);
      const convStore = new ConversationStore(db);
      const idStore = new MemoryIdentityStore();
      await idStore.saveLocalIdentity({ userId: "alice-u", deviceId: "alice-d", username: "alice", registrationId: 1, identityKeyPublic: new Uint8Array(32) });
      await convStore.upsert({ id: "conv-53", peerUserId: "bob-u", peerUsername: "bob", peerDeviceId: "bob-d", lastMessagePreview: "", lastMessageAt: 0, unreadCount: 0 });
      const oldId = "att-53-old";
      const failNewId = "att-53-fail-new";
      const rechunkNewId = "att-53-rechunk-new";
      const oldKey = generateMediaKey();
      const oldPrefix = generateNoncePrefix();
      const plaintext = new Uint8Array(64).map((_, i) => i + 1);
      const c0 = encryptChunk({ key: oldKey, noncePrefix: oldPrefix, attachmentId: oldId, chunkIndex: 0, chunkCount: 2, plaintextSize: 64, plaintext: plaintext.subarray(0, 32) });
      const c1 = encryptChunk({ key: oldKey, noncePrefix: oldPrefix, attachmentId: oldId, chunkIndex: 1, chunkCount: 2, plaintextSize: 64, plaintext: plaintext.subarray(32, 64) });
      const blobs = new Map<string, Uint8Array>([["file:///vault/" + oldId + ".genc", packCipherChunks([c0, c1])]]);
      await msgStore.insert({ id: "msg-53", clientId: "cid-53", conversationId: "conv-53", direction: "outgoing", kind: "file", plaintext: "[File]", senderDeviceId: "alice-d", attachmentId: oldId, status: "waiting_for_peer_key", createdAt: 100 });
      await attStore.upsert({
        attachmentId: oldId, messageId: "msg-53", kind: "file", mimeType: "application/octet-stream",
        plainSizeBytes: 64, chunkSize: 32, chunkCount: 2, mediaKey: oldKey, noncePrefix: oldPrefix,
        localUri: "file:///vault/" + oldId + ".genc", atRestEncrypted: true, transferState: "pending",
        uploadedChunks: [], downloadedChunks: [], createdAt: 100, updatedAt: 100, anonymousUploadToken: "exp-tok",
      });
      const deleteAnon = vi.fn(async () => undefined);
      let createId = failNewId;
      let createChunkSize = 32;
      let createChunkCount = 2;
      let failPut = true;
      const sealedApi = {
        issueAttachmentUploadToken: vi.fn(async () => ({ uploadTokenBase64: "tok-new", expiresAt: new Date(Date.now() + 3600_000).toISOString() })),
        createAnonymousAttachment: vi.fn(async () => ({ attachmentId: createId, chunkSizeBytes: createChunkSize, chunkCount: createChunkCount, expiresAt: new Date(Date.now() + 3600_000).toISOString() })),
        getAnonymousAttachmentStatus: vi.fn(async () => { throw new ApiError("EXPIRED", 401); }),
        putAnonymousAttachmentChunk: vi.fn(async () => { if (failPut) throw new Error("mid-upload boom"); }),
        completeAnonymousAttachment: vi.fn(async () => undefined),
        deleteAnonymousAttachment: deleteAnon,
      } as unknown as SealedSenderApi;
      const svc = new MediaTransferService({} as AttachmentsApi, msgStore, attStore, convStore, idStore, vi.fn(async () => ({ envelopeId: "env-53" })), makeFiles(plaintext), { mediaVault: makeFakeVault(blobs) });
      svc.setSealedSender(sealedApi, () => true);

      await svc.resumeInterrupted();
      expect(await attStore.get(oldId)).not.toBeNull();
      expect((await attStore.get(oldId))?.transferState).toBe("pending");
      expect(await attStore.get(failNewId)).toBeNull();
      expect((await msgStore.getById("msg-53"))?.attachmentId).toBe(oldId);
      expect(deleteAnon).toHaveBeenCalledWith("tok-new", failNewId);

      failPut = false;
      createId = rechunkNewId;
      createChunkSize = 64;
      createChunkCount = 1;
      await svc.resumeInterrupted();
      expect(await attStore.get(oldId)).toBeNull();
      const migrated = await attStore.get(rechunkNewId);
      expect(migrated).not.toBeNull();
      expect(migrated!.chunkCount).toBe(1);
      expect(migrated!.chunkSize).toBe(64);
      expect(migrated!.mediaKey).not.toEqual(oldKey);
      expect(migrated!.noncePrefix).not.toEqual(oldPrefix);
      expect((await msgStore.getById("msg-53"))?.attachmentId).toBe(rechunkNewId);
      const newPacked = blobs.get("file:///vault/" + rechunkNewId + ".genc")!;
      const dec = decryptChunk({ key: migrated!.mediaKey, noncePrefix: migrated!.noncePrefix, attachmentId: rechunkNewId, chunkIndex: 0, chunkCount: 1, plaintextSize: 64, ciphertext: unpackCipherChunks(newPacked, 1)[0]! });
      expect(dec).toEqual(plaintext);
    } finally {
      await db.deleteDatabase();
    }
  });

  it("SEC-103: fatal send failure clears anonymousUploadToken, calls deleteAnonymousAttachment, and clearAnonymousUploadTokens wipes cache", async () => {
    const db = new SqliteCliDatabase();
    await db.open();
    await new MigrationRunner().runMigrations(db);
    try {
      const msgStore = new MessageStore(db);
      const attStore = new AttachmentStore(db);
      const convStore = new ConversationStore(db);
      const idStore = new MemoryIdentityStore();
      await idStore.saveLocalIdentity({ userId: "alice-u", deviceId: "alice-d", username: "alice", registrationId: 1, identityKeyPublic: new Uint8Array(32) });
      await convStore.upsert({ id: "conv-103", peerUserId: "bob-u", peerUsername: "bob", peerDeviceId: "bob-d", lastMessagePreview: "", lastMessageAt: 0, unreadCount: 0 });
      const createdId = "att-103-fatal";
      const deleteAnon = vi.fn(async () => { throw new Error("delete network error"); });
      const sealedApi = {
        issueAttachmentUploadToken: vi.fn(async () => ({ uploadTokenBase64: "tok-103", expiresAt: new Date(Date.now() + 3600_000).toISOString() })),
        createAnonymousAttachment: vi.fn(async () => ({ attachmentId: createdId, chunkSizeBytes: 65536, chunkCount: 1, expiresAt: new Date(Date.now() + 3600_000).toISOString() })),
        getAnonymousAttachmentStatus: vi.fn(async () => ({ uploadedChunks: [], chunkCount: 1, status: "Uploading" })),
        putAnonymousAttachmentChunk: vi.fn(async () => { throw new Error("fatal-disk-or-server-error"); }),
        completeAnonymousAttachment: vi.fn(async () => undefined),
        deleteAnonymousAttachment: deleteAnon,
      } as unknown as SealedSenderApi;
      const plaintext = new Uint8Array(16).fill(7);
      const svc = new MediaTransferService({} as AttachmentsApi, msgStore, attStore, convStore, idStore, vi.fn(async () => ({ envelopeId: "env-103" })), makeFiles(plaintext), { mediaVault: makeFakeVault(new Map()) });
      svc.setSealedSender(sealedApi, () => true);
      await expect(svc.sendOutgoingMedia({ conversationId: "conv-103", uri: "file:///src.bin", kind: "file", mimeType: "application/octet-stream", fileName: "src.bin", allowUnchecked: true })).rejects.toThrow("fatal-disk-or-server-error");
      expect(deleteAnon).toHaveBeenCalledWith("tok-103", createdId);
      expect((await attStore.get(createdId))?.anonymousUploadToken).toBeUndefined();
      expect((await attStore.get(createdId))?.transferState).toBe("failed");
      svc.clearAnonymousUploadTokens();
      expect(((svc as unknown as { anonymousUploadTokens: Map<string, string> }).anonymousUploadTokens).size).toBe(0);
    } finally {
      await db.deleteDatabase();
    }
  });

  it("FEAT-54: remintAnonymousUploadFromDurable clears stale serverDomain and downloadToken when new upload omits them", async () => {
    const db = new SqliteCliDatabase();
    await db.open();
    await new MigrationRunner().runMigrations(db);
    try {
      const msgStore = new MessageStore(db);
      const attStore = new AttachmentStore(db);
      const convStore = new ConversationStore(db);
      const idStore = new MemoryIdentityStore();
      await idStore.saveLocalIdentity({ userId: "alice-54", deviceId: "alice-d54", username: "alice", registrationId: 1, identityKeyPublic: new Uint8Array(32).fill(1) });
      await convStore.upsert({ id: "conv-54", peerUserId: "bob-54", peerUsername: "bob", peerDeviceId: "bob-d54", lastMessagePreview: "", lastMessageAt: 0, unreadCount: 0 });
      const oldId = "att-54-old";
      const newId = "att-54-new";
      const key = generateMediaKey();
      const noncePrefix = generateNoncePrefix();
      const plaintext = new Uint8Array(32).fill(9);
      const blobs = new Map<string, Uint8Array>();
      blobs.set(`file:///vault/${oldId}.genc`, packCipherChunks([encryptChunk({ key, noncePrefix, attachmentId: oldId, chunkIndex: 0, chunkCount: 1, plaintextSize: 32, plaintext })]));
      await msgStore.insert({ id: "msg-54", clientId: "cid-54", conversationId: "conv-54", direction: "outgoing", kind: "file", plaintext: "[File]", senderDeviceId: "alice-d54", attachmentId: oldId, status: "waiting_for_peer_key", createdAt: 1000 });
      await attStore.upsert({ attachmentId: oldId, messageId: "msg-54", kind: "file", mimeType: "application/octet-stream", plainSizeBytes: 32, chunkSize: 65536, chunkCount: 1, mediaKey: key, noncePrefix, localUri: `file:///vault/${oldId}.genc`, atRestEncrypted: true, transferState: "pending", uploadedChunks: [], downloadedChunks: [], createdAt: 1000, updatedAt: 1000, serverDomain: "stale.test", downloadToken: "stale-cap-token", anonymousUploadToken: "expired-tok" });
      const sealedApi = {
        issueAttachmentUploadToken: vi.fn(async () => ({ uploadTokenBase64: "fresh-54", expiresAt: new Date(Date.now() + 3600_000).toISOString() })),
        createAnonymousAttachment: vi.fn(async () => ({ attachmentId: newId, chunkSizeBytes: 65536, chunkCount: 1, expiresAt: new Date(Date.now() + 3600_000).toISOString() })),
        getAnonymousAttachmentStatus: vi.fn(async () => { throw new ApiError("INVALID_UPLOAD_TOKEN", 401); }),
        putAnonymousAttachmentChunk: vi.fn(async () => undefined),
        completeAnonymousAttachment: vi.fn(async () => undefined),
      } as unknown as SealedSenderApi;
      const svc = new MediaTransferService({} as AttachmentsApi, msgStore, attStore, convStore, idStore, vi.fn(async () => ({ envelopeId: "env-54" })), makeFiles(plaintext), { mediaVault: makeFakeVault(blobs) });
      svc.setSealedSender(sealedApi, () => true);

      await svc.resumeInterrupted();
      const migrated = await attStore.get(newId);
      expect(migrated).not.toBeNull();
      expect(migrated!.serverDomain).toBeUndefined();
      expect(migrated!.downloadToken).toBeTruthy();
      expect(migrated!.downloadToken).not.toBe("stale-tok");
    } finally {
      await db.deleteDatabase();
    }
  });

  it("FEAT-56: deletes newly written .genc file when updateAttachmentId throws during remint rollback", async () => {
    const db = new SqliteCliDatabase();
    await db.open();
    await new MigrationRunner().runMigrations(db);
    try {
      const msgStore = new MessageStore(db);
      const attStore = new AttachmentStore(db);
      const convStore = new ConversationStore(db);
      const idStore = new MemoryIdentityStore();
      await idStore.saveLocalIdentity({ userId: "alice-56", deviceId: "alice-d56", username: "alice", registrationId: 1, identityKeyPublic: new Uint8Array(32).fill(1) });
      await convStore.upsert({ id: "conv-56", peerUserId: "bob-56", peerUsername: "bob", peerDeviceId: "bob-d56", lastMessagePreview: "", lastMessageAt: 0, unreadCount: 0 });
      const oldId = "att-56-old";
      const newId = "att-56-new";
      const key = generateMediaKey();
      const noncePrefix = generateNoncePrefix();
      const plaintext = new Uint8Array(32).fill(5);
      const blobs = new Map<string, Uint8Array>();
      blobs.set(`file:///vault/${oldId}.genc`, packCipherChunks([encryptChunk({ key, noncePrefix, attachmentId: oldId, chunkIndex: 0, chunkCount: 1, plaintextSize: 32, plaintext })]));
      await msgStore.insert({ id: "msg-56", clientId: "cid-56", conversationId: "conv-56", direction: "outgoing", kind: "file", plaintext: "[File]", senderDeviceId: "alice-d56", attachmentId: oldId, status: "waiting_for_peer_key", createdAt: 1000 });
      await attStore.upsert({ attachmentId: oldId, messageId: "msg-56", kind: "file", mimeType: "application/octet-stream", plainSizeBytes: 32, chunkSize: 65536, chunkCount: 1, mediaKey: key, noncePrefix, localUri: `file:///vault/${oldId}.genc`, atRestEncrypted: true, transferState: "pending", uploadedChunks: [], downloadedChunks: [], createdAt: 1000, updatedAt: 1000, anonymousUploadToken: "expired-tok" });
      const deleteAnon = vi.fn(async () => undefined);
      const sealedApi = {
        issueAttachmentUploadToken: vi.fn(async () => ({ uploadTokenBase64: "fresh-56", expiresAt: new Date(Date.now() + 3600_000).toISOString() })),
        createAnonymousAttachment: vi.fn(async () => ({ attachmentId: newId, chunkSizeBytes: 65536, chunkCount: 1, expiresAt: new Date(Date.now() + 3600_000).toISOString() })),
        getAnonymousAttachmentStatus: vi.fn(async () => { throw new ApiError("INVALID_UPLOAD_TOKEN", 401); }),
        putAnonymousAttachmentChunk: vi.fn(async () => undefined),
        completeAnonymousAttachment: vi.fn(async () => undefined),
        deleteAnonymousAttachment: deleteAnon,
      } as unknown as SealedSenderApi;
      const updateSpy = vi.spyOn(msgStore, "updateAttachmentId").mockRejectedValueOnce(new Error("pointer-swap-boom"));
      const svc = new MediaTransferService({} as AttachmentsApi, msgStore, attStore, convStore, idStore, vi.fn(async () => ({ envelopeId: "env-56" })), makeFiles(plaintext), { mediaVault: makeFakeVault(blobs) });
      svc.setSealedSender(sealedApi, () => true);

      await svc.resumeInterrupted();
      expect(updateSpy).toHaveBeenCalledTimes(1);
      expect(await attStore.get(newId)).toBeNull();
      expect(await attStore.get(oldId)).not.toBeNull();
      expect(blobs.has(`file:///vault/${newId}.genc`)).toBe(false);
      expect(blobs.has(`file:///vault/${oldId}.genc`)).toBe(true);
      expect(deleteAnon).toHaveBeenCalledWith("fresh-56", newId);
    } finally {
      await db.deleteDatabase();
    }
  });
});

describe("FEAT-57: persistOutgoingAtRest removes the newly written .genc when SQLite fails afterwards", () => {
  async function fixture(tag: string) {
    const db = new SqliteCliDatabase();
    await db.open();
    await new MigrationRunner().runMigrations(db);
    const msgStore = new MessageStore(db);
    const attStore = new AttachmentStore(db);
    const convStore = new ConversationStore(db);
    const idStore = new MemoryIdentityStore();
    await convStore.upsert({ id: "conv-" + tag, peerUserId: "bob-" + tag, peerUsername: "bob", peerDeviceId: "bob-d" + tag, lastMessagePreview: "", lastMessageAt: 0, unreadCount: 0 });
    const key = generateMediaKey();
    const noncePrefix = generateNoncePrefix();
    const plaintext = new Uint8Array(32).fill(7);
    const blobs = new Map<string, Uint8Array>();
    const row: LocalAttachment = { attachmentId: "att-" + tag, messageId: "msg-" + tag, kind: "file", mimeType: "application/octet-stream", plainSizeBytes: 32, chunkSize: 65536, chunkCount: 1, mediaKey: key, noncePrefix, sourceUri: "file:///src/" + tag, transferState: "uploading", uploadedChunks: [0], downloadedChunks: [], createdAt: 1000, updatedAt: 1000 };
    await msgStore.insert({ id: row.messageId, clientId: "cid-" + tag, conversationId: "conv-" + tag, direction: "outgoing", kind: "file", plaintext: "[File]", senderDeviceId: "alice-d", attachmentId: row.attachmentId, status: "sending", createdAt: 1000 });
    await attStore.upsert(row);
    const packed = packCipherChunks([encryptChunk({ key, noncePrefix, attachmentId: row.attachmentId, chunkIndex: 0, chunkCount: 1, plaintextSize: 32, plaintext })]);
    const svc = new MediaTransferService({} as AttachmentsApi, msgStore, attStore, convStore, idStore, vi.fn(async () => ({ envelopeId: "env-" + tag })), makeFiles(plaintext), { mediaVault: makeFakeVault(blobs) });
    return { db, attStore, row, packed, blobs, svc };
  }

  for (const failing of ["get", "upsert"] as const) {
    it(`deletes the new .genc and rethrows when attachmentStore.${failing} throws (direct helper call)`, async () => {
      const x = await fixture("57-" + failing);
      try {
        const spy = vi.spyOn(x.attStore, failing).mockRejectedValueOnce(new Error("sqlite-boom-" + failing));
        await expect(persistOutgoingAtRest((x.svc as unknown as { ctx: MediaTransferCtx }).ctx, x.row, x.packed)).rejects.toThrow("sqlite-boom-" + failing);
        expect(spy).toHaveBeenCalled();
        expect(x.blobs.has(`file:///vault/${x.row.attachmentId}.genc`)).toBe(false);
        const stored = await x.attStore.get(x.row.attachmentId);
        expect(stored?.atRestEncrypted ?? false).toBe(false);
        expect(stored?.localUri).toBeUndefined();
      } finally {
        await x.db.deleteDatabase();
      }
    });
  }

  it("keeps the .genc and records it when SQLite succeeds", async () => {
    const x = await fixture("57-ok");
    try {
      const saved = await persistOutgoingAtRest((x.svc as unknown as { ctx: MediaTransferCtx }).ctx, x.row, x.packed);
      expect(saved.atRestEncrypted).toBe(true);
      expect(x.blobs.has(`file:///vault/${x.row.attachmentId}.genc`)).toBe(true);
      expect((await x.attStore.get(x.row.attachmentId))?.localUri).toBe(saved.localUri);
    } finally {
      await x.db.deleteDatabase();
    }
  });

  for (const failing of ["get", "upsert"] as const) {
    it(`remintAnonymousUploadFromDurable leaves no orphaned new .genc when attachmentStore.${failing} throws inside persistOutgoingAtRest`, async () => {
      const db = new SqliteCliDatabase();
      await db.open();
      await new MigrationRunner().runMigrations(db);
      try {
        const msgStore = new MessageStore(db);
        const attStore = new AttachmentStore(db);
        const convStore = new ConversationStore(db);
        const idStore = new MemoryIdentityStore();
        await convStore.upsert({ id: "conv-57r", peerUserId: "bob-57r", peerUsername: "bob", peerDeviceId: "bob-d57r", lastMessagePreview: "", lastMessageAt: 0, unreadCount: 0 });
        const oldId = "att-57r-old";
        const newId = "att-57r-new-" + failing;
        const key = generateMediaKey();
        const noncePrefix = generateNoncePrefix();
        const plaintext = new Uint8Array(32).fill(5);
        const blobs = new Map<string, Uint8Array>();
        blobs.set(`file:///vault/${oldId}.genc`, packCipherChunks([encryptChunk({ key, noncePrefix, attachmentId: oldId, chunkIndex: 0, chunkCount: 1, plaintextSize: 32, plaintext })]));
        await msgStore.insert({ id: "msg-57r", clientId: "cid-57r", conversationId: "conv-57r", direction: "outgoing", kind: "file", plaintext: "[File]", senderDeviceId: "alice-d57r", attachmentId: oldId, status: "waiting_for_peer_key", createdAt: 1000 });
        await attStore.upsert({ attachmentId: oldId, messageId: "msg-57r", kind: "file", mimeType: "application/octet-stream", plainSizeBytes: 32, chunkSize: 65536, chunkCount: 1, mediaKey: key, noncePrefix, localUri: `file:///vault/${oldId}.genc`, atRestEncrypted: true, transferState: "pending", uploadedChunks: [], downloadedChunks: [], createdAt: 1000, updatedAt: 1000, anonymousUploadToken: "expired-tok" });
        const sealedApi = {
          issueAttachmentUploadToken: vi.fn(async () => ({ uploadTokenBase64: "fresh-57r", expiresAt: new Date(Date.now() + 3600_000).toISOString() })),
          createAnonymousAttachment: vi.fn(async () => ({ attachmentId: newId, chunkSizeBytes: 65536, chunkCount: 1, expiresAt: new Date(Date.now() + 3600_000).toISOString() })),
          getAnonymousAttachmentStatus: vi.fn(async () => { throw new ApiError("INVALID_UPLOAD_TOKEN", 401); }),
          putAnonymousAttachmentChunk: vi.fn(async () => undefined),
          completeAnonymousAttachment: vi.fn(async () => undefined),
          deleteAnonymousAttachment: vi.fn(async () => undefined),
        } as unknown as SealedSenderApi;
        const original = attStore[failing].bind(attStore);
        const spy = vi.spyOn(attStore, failing).mockImplementation((async (arg: unknown, ...rest: unknown[]) => {
          const id = typeof arg === "string" ? arg : (arg as LocalAttachment).attachmentId;
          if (id === newId) throw new Error("sqlite-boom-remint-" + failing);
          return (original as (...a: unknown[]) => unknown)(arg, ...rest);
        }) as never);
        const svc = new MediaTransferService({} as AttachmentsApi, msgStore, attStore, convStore, idStore, vi.fn(async () => ({ envelopeId: "env-57r" })), makeFiles(plaintext), { mediaVault: makeFakeVault(blobs) });
        svc.setSealedSender(sealedApi, () => true);

        await svc.resumeInterrupted();
        expect(spy).toHaveBeenCalled();
        expect(blobs.has(`file:///vault/${newId}.genc`)).toBe(false);
        expect(blobs.has(`file:///vault/${oldId}.genc`)).toBe(true);
        spy.mockRestore();
        expect(await attStore.get(newId)).toBeNull();
        expect(await attStore.get(oldId)).not.toBeNull();
      } finally {
        await db.deleteDatabase();
      }
    });
  }
});
