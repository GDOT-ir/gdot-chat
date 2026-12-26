import { signTestBytes } from "@/lib/test/sign-test-helper";
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { AttachmentStore } from "@/lib/db/attachment-store";
import { SqlBlockedSenderStore } from "@/lib/db/blocked-sender-store";
import { ConversationStore } from "@/lib/db/conversation-store";
import { CryptoKeyStore } from "@/lib/db/crypto-key-store";
import type { IDatabase, SqlParams } from "@/lib/db/database-types";
import { EnvelopeAttemptStore } from "@/lib/db/envelope-attempt-store";
import { EnvelopeQuarantineStore } from "@/lib/db/envelope-quarantine-store";
import { GroupReceiptStore } from "@/lib/db/group-receipt-store";
import { GroupStore } from "@/lib/db/group-store";
import { SqlHistoryTransferStore } from "@/lib/db/history-transfer-store";
import { IdentityStore } from "@/lib/db/identity-store";
import { MeshRelayStore } from "@/lib/db/mesh-relay-store";
import { MigrationRunner } from "@/lib/db/migration-runner";
import { SqlOwnSyncStore } from "@/lib/db/own-sync-store";
import { PendingOutgoingSendStore } from "@/lib/db/pending-outgoing-send-store";
import { PendingReceiptStore } from "@/lib/db/pending-receipt-store";
import { SenderKeyStore } from "@/lib/db/sender-key-store";
import { MediaBlobCacheStore } from "@/lib/media/media-blob-cache";
import { SqlDisappearingStore } from "@/lib/session/disappearing/disappearing-store";
import { SqliteCliDatabase } from "@/lib/test/sqlite-cli-database";

const hasSqlite = (() => { try { execFileSync("sqlite3", ["--version"], { stdio: "ignore" }); return true; } catch { return false; } })();
const SELECT_STAR_RE = /\bSELECT\s+(?:DISTINCT\s+)?(?:[a-zA-Z_][a-zA-Z0-9_]*\s*\.\s*)?\*/i;

function spyDb(inner: IDatabase) {
  const sqlLog: string[] = [];
  const db: IDatabase = {
    open: (p) => inner.open(p),
    close: () => inner.close(),
    isOpen: () => inner.isOpen(),
    deleteDatabase: () => inner.deleteDatabase(),
    run: async (sql, params?: SqlParams) => { sqlLog.push(sql); return inner.run(sql, params); },
    getFirst: async <T,>(sql: string, params?: SqlParams) => { sqlLog.push(sql); return inner.getFirst<T>(sql, params); },
    getAll: async <T,>(sql: string, params?: SqlParams) => { sqlLog.push(sql); return inner.getAll<T>(sql, params); },
    withTransaction: (fn) => inner.withTransaction(fn),
  };
  return { db, sqlLog };
}

describe.skipIf(!hasSqlite)("PERF-37 explicit column lists across all 17 lib/ SQLite stores", () => {
  const openDbs: SqliteCliDatabase[] = [];
  afterEach(async () => {
    while (openDbs.length > 0) await openDbs.pop()!.close();
  });

  it("executes every store's replaced queries with zero SELECT * and omits ciphertext from quarantine metadata scan", async () => {
    const raw = new SqliteCliDatabase();
    await raw.open();
    openDbs.push(raw);
    await new MigrationRunner().runMigrations(raw);
    const { db, sqlLog } = spyDb(raw);
    const now = 1_700_000_000_000;

    // 1. ConversationStore
    const convStore = new ConversationStore(db);
    const convId = randomUUID();
    const peerUid = randomUUID();
    await convStore.upsert({ id: convId, peerUserId: peerUid, peerUsername: "alice", peerDeviceId: "d1", lastMessagePreview: "hi", lastMessageAt: now, unreadCount: 1 });
    expect((await convStore.listAll()).map((c) => c.id)).toEqual([convId]);
    expect((await convStore.getByPeer(peerUid))?.id).toBe(convId);
    expect((await convStore.getById(convId))?.peerUsername).toBe("alice");

    // 2. AttachmentStore
    const attStore = new AttachmentStore(db);
    const attId = randomUUID();
    const msgId = randomUUID();
    await db.run(
      "INSERT INTO messages (id, client_id, conversation_id, direction, kind, plaintext, status, sender_device_id, created_at) VALUES (?,?,?,?,?,?,?,?,?)",
      [msgId, randomUUID(), convId, "incoming", "image", "", "delivered", "d1", now],
    );
    await attStore.upsert({
      attachmentId: attId,
      messageId: msgId,
      kind: "image",
      mimeType: "image/jpeg",
      plainSizeBytes: 123,
      chunkSize: 64,
      chunkCount: 2,
      mediaKey: randomBytes(32),
      noncePrefix: randomBytes(12),
      transferState: "pending",
      uploadedChunks: [],
      downloadedChunks: [],
      createdAt: now,
      updatedAt: now,
    });
    expect((await attStore.get(attId))?.messageId).toBe(msgId);
    expect((await attStore.getByMessageId(msgId))?.attachmentId).toBe(attId);
    expect((await attStore.listIncomplete()).map((a) => a.attachmentId)).toEqual([attId]);

    // 3. SqlBlockedSenderStore
    const blockedStore = new SqlBlockedSenderStore(db);
    await blockedStore.block({ senderUserId: "u-bad", senderUsername: "bad", blockedAtMs: now });
    expect((await blockedStore.list()).length).toBe(1);

    // 4. CryptoKeyStore
    const keyStore = new CryptoKeyStore(db);
    await keyStore.saveSignedPreKey({ keyId: 1, publicKey: randomBytes(32), privateKey: randomBytes(32), signature: signTestBytes("perf37-spk", new Uint8Array([1])) });
    await keyStore.saveOneTimePreKeys([{ keyId: 2, publicKey: randomBytes(32), privateKey: randomBytes(32) }]);
    expect((await keyStore.getSignedPreKey(1))?.keyId).toBe(1);
    expect((await keyStore.getOneTimePreKey(2))?.keyId).toBe(2);
    expect((await keyStore.listSignedPreKeys()).map((k) => k.keyId)).toEqual([1]);
    expect((await keyStore.listOneTimePreKeys()).map((k) => k.keyId)).toEqual([2]);

    // 5. EnvelopeAttemptStore
    const attemptStore = new EnvelopeAttemptStore(db);
    const envId = randomUUID();
    await attemptStore.recordAttempt(envId, "decrypt", "BadMac", now);
    expect((await attemptStore.get(envId))?.attemptCount).toBe(1);

    // 6. EnvelopeQuarantineStore (+ metadata scan omitting ciphertext)
    const qStore = new EnvelopeQuarantineStore(db);
    const qInserted = await qStore.upsertPending({
      serverEnvelopeId: envId,
      senderDeviceId: "d-stranger",
      senderUserId: "u-stranger",
      kind: "message_request",
      messageType: 3,
      ciphertext: randomBytes(48),
      errorClass: "unknown_sender",
      errorName: "NotTrusted",
      createdAt: now,
    });
    expect((await qStore.getByServerEnvelopeId(envId))?.id).toBe(qInserted.id);
    expect((await qStore.listPendingMessageRequests()).length).toBe(1);
    expect(await qStore.listPendingIdentityForPeer("u-stranger")).toEqual([]);
    const qMetaLogStart = sqlLog.length;
    const qMeta = await qStore.listPendingMessageRequestMetadata();
    expect(qMeta.map((r) => r.id)).toEqual([qInserted.id]);
    expect("ciphertext" in qMeta[0]!).toBe(false);
    expect(sqlLog.slice(qMetaLogStart).join(" ")).not.toMatch(/\bciphertext\b/i);

    // 7. GroupStore & 8. GroupReceiptStore
    const groupStore = new GroupStore(db);
    const gid = randomUUID();
    await groupStore.upsertGroup({ id: gid, encryptedMetadata: null, title: "T", createdByUserId: "u1", createdAt: now, myRole: "admin", lastMessagePreview: "", lastMessageAt: now, unreadCount: 0 });
    expect((await groupStore.getGroup(gid))?.title).toBe("T");
    expect((await groupStore.listGroups()).map((g) => g.id)).toEqual([gid]);
    const rcptStore = new GroupReceiptStore(db);
    const cmid = randomUUID();
    await rcptStore.upsert({ groupId: gid, clientMessageId: cmid, fromUserId: "u2", fromDeviceId: "d2", kind: "delivered", at: now });
    expect((await rcptStore.listForMessage(gid, cmid)).length).toBe(1);

    // 9. SqlHistoryTransferStore
    const htStore = new SqlHistoryTransferStore(db);
    const tid = randomUUID();
    await htStore.save({
      transferId: tid, role: "source", peerDeviceId: "d2", state: "sending", mediaMode: "all",
      rootKey: randomBytes(32), transcript: null, listVersion: 1, nextSeg: 0, cursor: null,
      acked: [], pending: [], stats: { segments: 0, messages: 0, bytes: 0 }, error: null,
      createdAt: now, updatedAt: now,
    });
    expect((await htStore.get(tid))?.transferId).toBe(tid);
    expect((await htStore.list()).map((t) => t.transferId)).toEqual([tid]);

    // 10. IdentityStore
    const idStore = new IdentityStore(db);
    await idStore.saveRemoteIdentity({
      peerUserId: peerUid, peerDeviceId: "d1", identityKeyPublic: randomBytes(32),
      safetyNumber: "12345", verified: true, keyChanged: false, lastSeenKeyFingerprint: "fp",
    });
    expect((await idStore.getRemoteIdentity("d1"))?.verified).toBe(true);
    expect((await idStore.listRemoteIdentities()).length).toBe(1);

    // 11. MeshRelayStore
    const meshStore = new MeshRelayStore(db);
    await meshStore.enqueue(
      {
        envelopeId: "mesh-1", isOwn: true, isMedia: false, byteSize: 16, hopCount: 0, maxHops: 3,
        expiresAt: now + 60_000, createdAt: now, envelopeBlob: randomBytes(16), status: "queued",
      },
      { relayTextMaxBytes: 1_000_000, relayMediaMaxBytes: 1_000_000 },
    );
    expect((await meshStore.getQueued("mesh-1"))?.envelopeId).toBe("mesh-1");
    expect((await meshStore.listQueued(now)).length).toBe(1);
    await meshStore.upsertMediaTransfer({
      transferId: "mt-1", direction: "outgoing", peerId: "p1", filePath: "/tmp/x", fileSha256: "abc",
      totalBytes: 100, chunkSize: 50, totalChunks: 2, ackedBitmap: "00", activeTransport: "ble",
      state: "transferring", updatedAt: now,
    });
    expect((await meshStore.getMediaTransfer("mt-1"))?.state).toBe("transferring");
    expect((await meshStore.listMediaTransfers("transferring")).length).toBe(1);
    expect((await meshStore.listMediaTransfers()).length).toBe(1);

    // 12. SqlOwnSyncStore
    const ownStore = new SqlOwnSyncStore(db);
    await ownStore.enqueueReadSync({ id: "rs-1", items: [], createdAt: now, nextAttemptAt: now, attempts: 0 });
    expect((await ownStore.listReadSyncDue(now, 10)).length).toBe(1);
    await ownStore.park({ key: "pk-1", kind: "read", data: { ok: true }, expiresAt: now + 60_000 });
    expect((await ownStore.takeParked(["pk-1"], now)).length).toBe(1);

    // 13. PendingOutgoingSendStore
    const posStore = new PendingOutgoingSendStore(db);
    const posId = randomUUID();
    await posStore.enqueue({ clientMessageId: posId, localMessageId: msgId, conversationId: convId, plaintext: "queued", createdAt: now, nextAttemptAt: now });
    expect((await posStore.listDue(now, 10)).map((x) => x.clientMessageId)).toEqual([posId]);
    expect((await posStore.get(posId))?.plaintext).toBe("queued");

    // 14. PendingReceiptStore
    const prStore = new PendingReceiptStore(db);
    const prId = randomUUID();
    await prStore.enqueue([{ clientMessageId: prId, conversationId: convId, peerUserId: peerUid, peerDeviceId: "d1", createdAt: now, nextAttemptAt: now }]);
    expect((await prStore.listDue(now, 10)).map((x) => x.clientMessageId)).toEqual([prId]);
    expect((await prStore.listDueForConversation(convId, now, 10)).map((x) => x.clientMessageId)).toEqual([prId]);
    expect((await prStore.get(prId))?.peerDeviceId).toBe("d1");

    // 15. SenderKeyStore
    const skStore = new SenderKeyStore(db);
    await skStore.upsert({
      groupId: gid, senderUserId: "u1", senderDeviceId: "d1", keyId: 7, iteration: 0,
      chainKey: randomBytes(32), signingPublicKey: randomBytes(32), signingPrivateKey: randomBytes(32),
      isOwn: true, updatedAt: now,
    });
    expect((await skStore.get(gid, "u1", "d1", 7))?.keyId).toBe(7);
    expect((await skStore.get(gid, "u1", "d1"))?.keyId).toBe(7);
    expect((await skStore.getOwn(gid, "u1", "d1"))?.keyId).toBe(7);
    expect((await skStore.listForGroup(gid)).length).toBe(1);

    // 16. MediaBlobCacheStore
    const blobCache = new MediaBlobCacheStore(db);
    expect(await blobCache.put("mb-1", new Uint8Array([1, 2, 3]), now)).toBe("stored");
    expect((await blobCache.get("mb-1", now))?.ciphertext).toEqual(new Uint8Array([1, 2, 3]));

    // 17. SqlDisappearingStore
    const dispStore = new SqlDisappearingStore(db);
    await dispStore.track({ messageId: msgId, conversationId: convId, isGroup: false, direction: "incoming", ttlSec: 60, expiresAtMs: now });
    expect((await dispStore.get(msgId))?.ttlSec).toBe(60);
    expect((await dispStore.listDue(now, 10)).map((e) => e.messageId)).toEqual([msgId]);

    // Every single executed SQL statement across ALL 17 stores must have ZERO SELECT *
    const bad = sqlLog.filter((q) => SELECT_STAR_RE.test(q));
    expect(bad).toEqual([]);
  });
});
