/**
 * SEC-96 + FEAT-48 live server E2E test (isolated fixtures):
 *  - Verifies anonymous attachment upload + GET /v1/sealed/attachments/{id} status check
 *    + restart-simulated resume works for BOTH 1:1 and group chats.
 *  - Intercepts globalThis.fetch to prove ZERO Authorization headers are ever sent on
 *    anonymous create, status, chunk PUT, or complete calls.
 *  - Verifies persisted anonymousUploadToken survives service recreation and is cleared
 *    from SQLite upon completion.
 */
import { describe, expect, it } from "vitest";

import { ApiClient } from "@/lib/api/api-client";
import { AttachmentsApi } from "@/lib/api/attachments-api";
import { SealedSenderApi } from "@/lib/api/sealed-sender-api";
import { generateProfileDownloadToken, hashProfileDownloadToken } from "@/lib/crypto/profile-photo-crypto";
import { encryptChunk } from "@/lib/crypto/media-aead";
import { AttachmentStore } from "@/lib/db/attachment-store";
import { ConversationStore } from "@/lib/db/conversation-store";
import { MessageStore } from "@/lib/db/message-store";
import { MigrationRunner } from "@/lib/db/migration-runner";
import type { Conversation, LocalAttachment, LocalMessage } from "@/lib/db/types";
import { packCipherChunks } from "@/lib/media/media-pack";
import type { MediaPlaybackVault } from "@/lib/media/media-playback-vault";
import { MediaTransferService } from "@/lib/media/media-transfer";
import { MemoryRandomAccessFile } from "@/lib/media/random-access-file";
import type { AuthStore } from "@/lib/session/auth-store";
import { MemoryIdentityStore } from "@/lib/test/memory-stores";
import { SqliteCliDatabase } from "@/lib/test/sqlite-cli-database";
import { newMikUser } from "./mik-phone";

const API_BASE = (process.env.EXPO_PUBLIC_API_URL || "http://127.0.0.1:5066/v1").replace(/\/v1\/?$/, "");

async function makeHeaderSpySealedApi(realToken: string): Promise<{
  api: SealedSenderApi;
  anonHeaders: { method: string; url: string; authHeader: string | null }[];
  restore: () => void;
}> {
  const anonHeaders: { method: string; url: string; authHeader: string | null }[] = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes("/sealed/attachments") && !url.endsWith("/upload-token")) {
      const h = new Headers(init?.headers);
      anonHeaders.push({ method: init?.method ?? "GET", url, authHeader: h.get("authorization") });
    }
    return origFetch(input, init);
  };
  const authStore = {
    getAccessToken: async () => realToken,
    getAccessTokenExpiresAt: async () => new Date(Date.now() + 3_600_000).toISOString(),
    getRefreshToken: async () => null,
  } as unknown as AuthStore;
  const client = new ApiClient(authStore, API_BASE + "/v1");
  return {
    api: new SealedSenderApi(client),
    anonHeaders,
    restore: () => {
      globalThis.fetch = origFetch;
    },
  };
}

describe("SEC-96 + FEAT-48 live server E2E anonymous attachment upload & resume", () => {
  it("resumes anonymous 1:1 and group uploads after restart with zero Authorization headers", async () => {
    const alice = await newMikUser("s96a");
    const bob = await newMikUser("s96b");
    const aliceToken = (await alice.stack.authStore.getAccessToken())!;

    // Create a real group containing Alice + Bob
    const group = await alice.stack.groupsApi.create({
      memberUserIds: [bob.stack.userId],
    });

    const db = new SqliteCliDatabase();
    await db.open();
    await new MigrationRunner().runMigrations(db);
    const spy = await makeHeaderSpySealedApi(aliceToken);
    const blobs = new Map<string, Uint8Array>();

    try {
      const convStore = new ConversationStore(db);
      const msgStore = new MessageStore(db);
      const attStore = new AttachmentStore(db);
      const idStore = new MemoryIdentityStore();
      await idStore.saveLocalIdentity({
        userId: alice.stack.userId,
        deviceId: alice.phone.deviceId,
        username: alice.acct.username,
        identityKeyPublic: alice.phone.identityKey,
        registrationId: alice.phone.registrationId,
      });

      const vault = {
        persistOutgoingAtRest: async (id: string, packed: Uint8Array) => {
          const uri = `file:///e2e/${id}.genc`;
          blobs.set(uri, packed.slice());
          return uri;
        },
        readDurablePacked: async (uri: string) => blobs.get(uri)!.slice(),
        scrubPlaintextSource: async () => undefined,
      } as unknown as MediaPlaybackVault;

      const cases: { label: string; conv: Conversation; groupId?: string }[] = [
        {
          label: "1to1",
          conv: {
            id: "conv:" + bob.stack.userId,
            peerUserId: bob.stack.userId,
            peerUsername: bob.acct.username,
            peerDeviceId: bob.phone.deviceId,
            lastMessagePreview: "",
            lastMessageAt: 0,
            unreadCount: 0,
          },
        },
        {
          label: "group",
          groupId: group.id,
          conv: {
            id: group.id,
            peerUserId: alice.stack.userId,
            peerUsername: "group",
            peerDeviceId: alice.phone.deviceId,
            lastMessagePreview: "",
            lastMessageAt: 0,
            unreadCount: 0,
          },
        },
      ];

      for (const tc of cases) {
        await convStore.upsert(tc.conv);
        const plain = new Uint8Array(256).fill(tc.groupId ? 0x42 : 0x24);
        const key = crypto.getRandomValues(new Uint8Array(32));
        const noncePrefix = crypto.getRandomValues(new Uint8Array(8));

        // 1. Issue anonymous upload token + create anonymous attachment (no chunks uploaded yet).
        const tokRes = await spy.api.issueAttachmentUploadToken(
          tc.groupId
            ? { groupId: tc.groupId, sizeBytes: plain.byteLength }
            : { recipientUserId: bob.stack.userId, sizeBytes: plain.byteLength },
        );
        const dlToken = generateProfileDownloadToken();
        const dlHash = hashProfileDownloadToken(dlToken);
        const created = await spy.api.createAnonymousAttachment(
          tokRes.uploadTokenBase64,
          tc.groupId
            ? { groupId: tc.groupId, sizeBytes: plain.byteLength }
            : { recipientUserId: bob.stack.userId, sizeBytes: plain.byteLength },
          dlHash,
        );

        const msgId = `msg-${tc.label}`;
        const localMsg: LocalMessage = {
          id: msgId,
          clientId: `cid-${tc.label}`,
          conversationId: tc.conv.id,
          direction: "outgoing",
          kind: "file",
          plaintext: "[File]",
          senderDeviceId: alice.phone.deviceId,
          attachmentId: created.attachmentId,
          status: tc.groupId ? "waiting_for_group_key" : "waiting_for_peer_key",
          createdAt: Date.now(),
        };
        await msgStore.insert(localMsg);

        const cipher = encryptChunk({
          key,
          noncePrefix,
          attachmentId: created.attachmentId,
          chunkIndex: 0,
          chunkCount: created.chunkCount,
          plaintextSize: plain.byteLength,
          plaintext: plain,
        });
        const uri = `file:///e2e/${created.attachmentId}.genc`;
        blobs.set(uri, packCipherChunks([cipher]));

        const row: LocalAttachment = {
          attachmentId: created.attachmentId,
          messageId: msgId,
          kind: "file",
          mimeType: "application/octet-stream",
          plainSizeBytes: plain.byteLength,
          chunkSize: created.chunkSizeBytes,
          chunkCount: created.chunkCount,
          mediaKey: key,
          noncePrefix,
          localUri: uri,
          groupId: tc.groupId,
          atRestEncrypted: true,
          transferState: "pending",
          uploadedChunks: [],
          downloadedChunks: [],
          createdAt: Date.now(),
          updatedAt: Date.now(),
          anonymousUploadToken: tokRes.uploadTokenBase64,
        };
        await attStore.upsert(row);

        // 2. Simulate restart: brand-new MediaTransferService with empty in-memory token map.
        const resumedSvc = new MediaTransferService(
          new AttachmentsApi(alice.stack.apiClient),
          msgStore,
          attStore,
          convStore,
          idStore,
          async () => ({ envelopeId: `env-${tc.label}` }),
          {
            openExistingFile: async () => new MemoryRandomAccessFile(plain.slice()),
            createOutputFile: async () => ({
              file: new MemoryRandomAccessFile(new Uint8Array(0)),
              uri: "file:///tmp/unused",
            }),
          },
          {
            mediaVault: vault,
            sendGroupPlaintext: async () => ({ envelopeIds: [`genv-${tc.label}`] }),
          },
        );
        resumedSvc.setSealedSender(spy.api, () => true);

        await resumedSvc.resumeInterrupted();

        // Persisted token must be cleared on completion
        expect((await attStore.get(created.attachmentId))?.anonymousUploadToken).toBeUndefined();
        expect((await msgStore.getById(msgId))?.status).not.toBe("download_failed");

        // Bob can download the anonymously uploaded attachment cleanly
        const downloaded = await bob.stack.attachmentsApi.getAnonymousChunk(created.attachmentId, 0, dlToken);
        expect(downloaded.byteLength).toBe(cipher.byteLength);
      }

      // Every single anonymous attachment HTTP call carried ZERO Authorization header
      expect(spy.anonHeaders.length).toBeGreaterThanOrEqual(8); // 2 x (create, status, put, complete)
      for (const entry of spy.anonHeaders) {
        expect(entry.authHeader, `Leaked Authorization on ${entry.method} ${entry.url}`).toBeNull();
      }
      // Explicitly verify GET status endpoint was exercised for both 1:1 and group
      const statusCalls = spy.anonHeaders.filter((h) => h.method === "GET");
      expect(statusCalls.length).toBe(2);
    } finally {
      spy.restore();
      await db.close();
    }
  }, 60_000);
});
