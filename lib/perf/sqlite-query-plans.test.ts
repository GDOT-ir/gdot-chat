import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { AttachmentStore } from "@/lib/db/attachment-store";
import { SqlBlockedSenderStore } from "@/lib/db/blocked-sender-store";
import { ConversationStore } from "@/lib/db/conversation-store";
import { DraftStore } from "@/lib/db/draft-store";
import { EnvelopeAttemptStore } from "@/lib/db/envelope-attempt-store";
import { EnvelopeQuarantineStore } from "@/lib/db/envelope-quarantine-store";
import { GroupReceiptStore } from "@/lib/db/group-receipt-store";
import { GroupStore } from "@/lib/db/group-store";
import { IdentityStore } from "@/lib/db/identity-store";
import { MeshRelayStore } from "@/lib/db/mesh-relay-store";
import { MessageStore } from "@/lib/db/message-store";
import { MigrationRunner } from "@/lib/db/migration-runner";
import { NotificationRouteStore } from "@/lib/db/notification-route-store";
import { OutboxStore } from "@/lib/db/outbox-store";
import { SqlOwnSyncStore } from "@/lib/db/own-sync-store";
import { PendingOutgoingSendStore } from "@/lib/db/pending-outgoing-send-store";
import { PendingReceiptStore } from "@/lib/db/pending-receipt-store";
import { ReactionStore } from "@/lib/db/reaction-store";
import { SenderKeyStore } from "@/lib/db/sender-key-store";
import { SessionStore } from "@/lib/db/session-store";
import { checkAllowlistCaps, formatAllowlistCapIssues } from "@/lib/security/allowlist-caps";
import { SqliteCliDatabase } from "@/lib/test/sqlite-cli-database";
import {
  explainCapturedQueries,
  findFullTableScans,
  SqlCaptureDatabase,
} from "./sqlite-query-plans";
import { SQLITE_SCAN_ALLOWLIST, SQLITE_SCAN_ALLOWLIST_CAPS } from "./sqlite-query-plans.allowlist";

const open: SqliteCliDatabase[] = [];
afterEach(async () => {
  for (const db of open.splice(0)) await db.deleteDatabase();
});

async function setupMigratedDb() {
  const raw = new SqliteCliDatabase();
  open.push(raw);
  await raw.open();
  await new MigrationRunner().runMigrations(raw);
  const capture = new SqlCaptureDatabase(raw);
  return { raw, capture };
}

describe("SQLite query-plan guard", () => {
  it("flags full table SCAN and allows index SEARCH, COVERING INDEX, FTS, and meta tables", () => {
    const bad = findFullTableScans("list", "SELECT * FROM messages WHERE foo = ?", [
      { id: 1, parent: 0, notused: 0, detail: "SCAN messages" },
    ]);
    expect(bad).toHaveLength(1);
    expect(bad[0]?.key).toBe("list::messages");

    const ok = findFullTableScans("list", "SELECT * FROM messages WHERE conversation_id = ?", [
      { id: 1, parent: 0, notused: 0, detail: "SEARCH messages USING INDEX idx_messages_conv (conversation_id=?)" },
      { id: 2, parent: 0, notused: 0, detail: "SCAN conversations USING COVERING INDEX idx_conv_last_at" },
      { id: 3, parent: 0, notused: 0, detail: "SCAN messages_fts VIRTUAL TABLE INDEX 0:M1" },
      { id: 4, parent: 0, notused: 0, detail: "SCAN schema_migrations" },
    ]);
    expect(ok).toEqual([]);
  });

  it("checks EXPLAIN QUERY PLAN for hot queries extracted from real stores", async () => {
    const { raw, capture } = await setupMigratedDb();
    const convStore = new ConversationStore(capture);
    const msgStore = new MessageStore(capture);
    const attStore = new AttachmentStore(capture);
    const groupStore = new GroupStore(capture);
    const attemptStore = new EnvelopeAttemptStore(capture);
    const quarantineStore = new EnvelopeQuarantineStore(capture);
    const blockedStore = new SqlBlockedSenderStore(capture);
    const groupReceiptStore = new GroupReceiptStore(capture);
    const reactionStore = new ReactionStore(capture);
    const outboxStore = new OutboxStore(capture);
    const pendingSendStore = new PendingOutgoingSendStore(capture);
    const pendingReceiptStore = new PendingReceiptStore(capture);
    const ownSyncStore = new SqlOwnSyncStore(capture);
    const notifRouteStore = new NotificationRouteStore(capture);
    const senderKeyStore = new SenderKeyStore(capture);
    const meshStore = new MeshRelayStore(capture);
    const draftStore = new DraftStore(capture);
    const identityStore = new IdentityStore(capture);
    const sessionStore = new SessionStore(capture);

    const convId = randomUUID();
    const peerUserId = randomUUID();
    const peerDeviceId = randomUUID();
    const groupId = randomUUID();
    const memberUserId = randomUUID();
    const msgId = randomUUID();
    const clientId = randomUUID();
    const serverEnvId = randomUUID();
    const attachmentId = randomUUID();
    const meshEnvId = randomUUID();
    const readSyncId = randomUUID();
    const parkKey = "read:" + clientId;
    const now = Date.now();
    let routeToken = "";

    await capture.withLabel("seed", async () => {
      await convStore.upsert({
        id: convId,
        peerUserId,
        peerUsername: "alice",
        peerDeviceId,
        lastMessagePreview: "hello world",
        lastMessageAt: now,
        unreadCount: 2,
      });
      await msgStore.insert({
        id: msgId,
        conversationId: convId,
        senderUserId: peerUserId,
        senderDeviceId: peerDeviceId,
        direction: "incoming",
        kind: "text",
        plaintext: "hello searchable world",
        clientId,
        serverEnvelopeId: serverEnvId,
        status: "delivered",
        createdAt: now,
      });
      await attStore.upsert({
        attachmentId,
        messageId: msgId,
        kind: "image",
        mimeType: "image/jpeg",
        plainSizeBytes: 1024,
        chunkSize: 1024,
        chunkCount: 1,
        mediaKey: new Uint8Array(32),
        noncePrefix: new Uint8Array(12),
        localUri: undefined,
        sourceUri: undefined,
        transferState: "downloading",
        uploadedChunks: [],
        downloadedChunks: [],
        createdAt: now,
        updatedAt: now,
      });
      await groupStore.upsertGroup({
        id: groupId,
        encryptedMetadata: null,
        createdByUserId: memberUserId,
        createdAt: now,
        myRole: "admin",
        lastMessagePreview: "group hi",
        lastMessageAt: now,
        unreadCount: 1,
      });
      await groupStore.upsertMember({
        groupId,
        userId: memberUserId,
        username: "bob",
        role: "member",
        joinedAt: now,
        leftAt: null,
      });
      await attemptStore.recordAttempt(serverEnvId, "transient", "NetworkError", now);
      await quarantineStore.upsertPending({
        serverEnvelopeId: randomUUID(),
        senderDeviceId: peerDeviceId,
        kind: "message_request",
        messageType: 2,
        ciphertext: new Uint8Array([1, 2, 3]),
        errorClass: "quarantine",
        errorName: "UnknownSender",
        createdAt: now,
      });
      await blockedStore.block({
        senderUserId: peerUserId,
        senderDeviceId: peerDeviceId,
        senderUsername: "spammer",
        blockedAtMs: now,
      });
      await groupReceiptStore.upsert({
        groupId,
        clientMessageId: clientId,
        fromUserId: memberUserId,
        fromDeviceId: peerDeviceId,
        kind: "delivered",
        at: now,
      });
      await reactionStore.apply(msgId, "👍", peerUserId, "add");
      await outboxStore.upsertPending({
        clientMessageId: clientId,
        localMessageId: msgId,
        conversationId: convId,
        peerUserId,
        peerDeviceId,
        plaintext: "outbox text",
        createdAt: now,
        expiresAt: now + 60_000,
        groupId,
      });
      await pendingSendStore.enqueue({
        clientMessageId: clientId,
        localMessageId: msgId,
        conversationId: convId,
        plaintext: "retry text",
        createdAt: now,
        nextAttemptAt: now,
      });
      await pendingReceiptStore.enqueue([
        {
          clientMessageId: clientId,
          conversationId: convId,
          peerUserId,
          peerDeviceId,
          createdAt: now,
          nextAttemptAt: now,
        },
      ]);
      await ownSyncStore.markRead([{ messageId: msgId, conversationId: convId, readAtMs: now }]);
      await ownSyncStore.enqueueReadSync({
        id: readSyncId,
        items: [],
        createdAt: now,
        nextAttemptAt: now,
        attempts: 0,
      });
      await ownSyncStore.park({
        key: parkKey,
        kind: "read",
        data: { ok: true },
        expiresAt: now + 60_000,
      });
      routeToken = await notifRouteStore.create({ kind: "conversation", id: convId }, { now });
      await senderKeyStore.upsert({
        groupId,
        senderUserId: memberUserId,
        senderDeviceId: peerDeviceId,
        keyId: 1,
        iteration: 0,
        chainKey: new Uint8Array(32),
        signingPublicKey: new Uint8Array(32),
        signingPrivateKey: new Uint8Array(32),
        isOwn: true,
        updatedAt: now,
      });
      await meshStore.markSeen(meshEnvId, now, now + 60_000);
      await meshStore.enqueue(
        {
          envelopeId: meshEnvId,
          isOwn: false,
          isMedia: false,
          byteSize: 128,
          hopCount: 0,
          maxHops: 4,
          expiresAt: now + 60_000,
          createdAt: now,
          envelopeBlob: new Uint8Array([1, 2, 3]),
          status: "queued",
        },
        { relayTextMaxBytes: 1024 * 1024, relayMediaMaxBytes: 1024 * 1024 },
      );
      await draftStore.set(convId, "draft");
    });

    // Execute real store query paths (hot local paths across all stores).
    await capture.withLabel("conversations.listAll", () => convStore.listAll());
    await capture.withLabel("conversations.count", () => convStore.count());
    await capture.withLabel("conversations.getByPeer", () => convStore.getByPeer(peerUserId));
    await capture.withLabel("conversations.getById", () => convStore.getById(convId));

    await capture.withLabel("messages.listByConversation", () => msgStore.listByConversation(convId, 50));
    await capture.withLabel("messages.listByConversationPaged", () => msgStore.listByConversation(convId, 50, now + 1));
    await capture.withLabel("messages.getById", () => msgStore.getById(msgId));
    await capture.withLabel("messages.getByClientId", () => msgStore.getByClientId(clientId));
    await capture.withLabel("messages.getByServerEnvelopeId", () => msgStore.getByServerEnvelopeId(serverEnvId));
    await capture.withLabel("messages.searchFts", () => msgStore.searchMessages({ query: "searchable", limit: 20 }));
    await capture.withLabel("messages.searchFtsInConv", () => msgStore.searchMessages({ query: "searchable", conversationId: convId, limit: 20 }));
    await capture.withLabel("messages.searchLikeShort", () => msgStore.searchMessages({ query: "hi", limit: 20 }));
    await capture.withLabel("messages.updateStatus", () => msgStore.updateStatus(msgId, "read"));
    await capture.withLabel("messages.updateServerEnvelopeId", () => msgStore.updateServerEnvelopeId(msgId, serverEnvId));

    await capture.withLabel("attachments.get", () => attStore.get(attachmentId));
    await capture.withLabel("attachments.getByMessageId", () => attStore.getByMessageId(msgId));
    await capture.withLabel("attachments.listIncomplete", () => attStore.listIncomplete());

    await capture.withLabel("groups.listGroups", () => groupStore.listGroups());
    await capture.withLabel("groups.listMembers", () => groupStore.listMembers(groupId, true));
    await capture.withLabel("groups.listActiveGroupIdsForMember", () => groupStore.listActiveGroupIdsForMember(memberUserId));
    await capture.withLabel("groups.listMembershipOps", () => groupStore.listMembershipOps(groupId));

    await capture.withLabel("envelopeAttempts.get", () => attemptStore.get(serverEnvId));
    await capture.withLabel("envelopeQuarantine.listPendingMessageRequests", () => quarantineStore.listPendingMessageRequests());
    await capture.withLabel("envelopeQuarantine.listPendingIdentityForPeer", () => quarantineStore.listPendingIdentityForPeer(peerUserId));
    await capture.withLabel("envelopeQuarantine.expireBefore", () => quarantineStore.expireBefore(now - 1));

    await capture.withLabel("blockedSenders.isBlocked", () => blockedStore.isBlocked({ senderUserId: peerUserId, senderDeviceId: peerDeviceId }));

    await capture.withLabel("groupReceipts.listForMessage", () => groupReceiptStore.listForMessage(groupId, clientId));
    await capture.withLabel("groupReceipts.aggregate", () => groupReceiptStore.aggregate(groupId, clientId));

    await capture.withLabel("reactions.listForMessage", () => reactionStore.listForMessage(msgId));
    await capture.withLabel("reactions.listForConversation", () => reactionStore.listForConversation(convId));
    await capture.withLabel("reactions.userHasReaction", () => reactionStore.userHasReaction(msgId, "👍", peerUserId));

    await capture.withLabel("outbox.get", () => outboxStore.get(clientId));
    await capture.withLabel("outbox.listPendingForPeerDevice", () => outboxStore.listPendingForPeerDevice(peerDeviceId, now));
    await capture.withLabel("outbox.listPendingForConversation", () => outboxStore.listPendingForConversation(convId, now));
    await capture.withLabel("outbox.listPendingGroups", () => outboxStore.listPendingGroups(now));
    await capture.withLabel("outbox.purgeExpired", () => outboxStore.purgeExpired(now - 1));
    await capture.withLabel("outbox.purgeReceipted", () => outboxStore.purgeReceipted());

    await capture.withLabel("pendingOutgoing.listDue", () => pendingSendStore.listDue(now + 1000, 20));
    await capture.withLabel("pendingOutgoing.get", () => pendingSendStore.get(clientId));

    await capture.withLabel("pendingReceipts.listDue", () => pendingReceiptStore.listDue(now + 1000, 20));
    await capture.withLabel("pendingReceipts.listDueForConversation", () => pendingReceiptStore.listDueForConversation(convId, now + 1000, 20));
    await capture.withLabel("pendingReceipts.get", () => pendingReceiptStore.get(clientId));

    await capture.withLabel("ownSync.isRead", () => ownSyncStore.isRead(msgId));
    await capture.withLabel("ownSync.countUnread", () => ownSyncStore.countUnread(convId));
    await capture.withLabel("ownSync.listReadSyncDue", () => ownSyncStore.listReadSyncDue(now + 1000, 20));
    await capture.withLabel("ownSync.nextReadSyncAttempt", () => ownSyncStore.nextReadSyncAttempt());
    await capture.withLabel("ownSync.takeParked", () => ownSyncStore.takeParked([parkKey], now));

    await capture.withLabel("notificationRoutes.consume", () => notifRouteStore.consume(routeToken, now));
    await capture.withLabel("notificationRoutes.purgeExpired", () => notifRouteStore.purgeExpired(now - 1));

    await capture.withLabel("senderKeys.get", () => senderKeyStore.get(groupId, memberUserId, peerDeviceId, 1));
    await capture.withLabel("senderKeys.getOwn", () => senderKeyStore.getOwn(groupId, memberUserId, peerDeviceId));
    await capture.withLabel("senderKeys.listForGroup", () => senderKeyStore.listForGroup(groupId));

    await capture.withLabel("meshRelay.hasSeen", () => meshStore.hasSeen(meshEnvId));
    await capture.withLabel("meshRelay.getQueued", () => meshStore.getQueued(meshEnvId));
    await capture.withLabel("meshRelay.listQueued", () => meshStore.listQueued(now));
    await capture.withLabel("meshRelay.purgeExpired", () => meshStore.purgeExpired(now - 1));
    await capture.withLabel("meshRelay.getStats", () => meshStore.getStats(now));
    await capture.withLabel("meshRelay.listMediaTransfers", () => meshStore.listMediaTransfers("transferring"));

    await capture.withLabel("drafts.get", () => draftStore.get(convId));
    await capture.withLabel("identity.getRemoteIdentity", () => identityStore.getRemoteIdentity(peerDeviceId));
    await capture.withLabel("sessions.get", () => sessionStore.get(peerDeviceId));

    const findings = await explainCapturedQueries(raw, capture.captured);
    const actualKeys = [...new Set(findings.map((f) => f.key))].sort();
    const allowKeys = Object.keys(SQLITE_SCAN_ALLOWLIST).sort();

    // Emit details on failure so triage is immediate.
    const unexpected = findings.filter((f) => !(f.key in SQLITE_SCAN_ALLOWLIST));
    const stale = allowKeys.filter((k) => !actualKeys.includes(k));

    expect(
      unexpected.map((u) => `${u.key}: ${u.detail} | ${u.sql}`),
      "Unexpected SQLite full table scan(s) found",
    ).toEqual([]);
    expect(stale, "Stale SQLite scan allow-list entries (remove and lower cap)").toEqual([]);

    const capResult = checkAllowlistCaps(
      Object.values(SQLITE_SCAN_ALLOWLIST).map((e) => e.trackerId),
      SQLITE_SCAN_ALLOWLIST_CAPS,
    );
    expect(formatAllowlistCapIssues(capResult)).toEqual([]);
  });

  it("catches a synthetic unindexed table scan against real SQLite", async () => {
    const { raw } = await setupMigratedDb();
    await raw.run("CREATE TABLE perf_synthetic_unindexed (id TEXT PRIMARY KEY, tag TEXT)");
    const bad = await explainCapturedQueries(raw, [
      { label: "synthetic.scan", sql: "SELECT * FROM perf_synthetic_unindexed WHERE tag = ?", params: ["x"] },
    ]);
    expect(bad.map((f) => f.key)).toEqual(["synthetic.scan::perf_synthetic_unindexed"]);

    await raw.run("CREATE INDEX idx_perf_synthetic_tag ON perf_synthetic_unindexed (tag)");
    const ok = await explainCapturedQueries(raw, [
      { label: "synthetic.indexed", sql: "SELECT * FROM perf_synthetic_unindexed WHERE tag = ?", params: ["x"] },
    ]);
    expect(ok).toEqual([]);
  });
});
