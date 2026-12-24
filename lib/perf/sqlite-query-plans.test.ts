import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { AttachmentStore } from "@/lib/db/attachment-store";
import { ConversationStore } from "@/lib/db/conversation-store";
import { EnvelopeAttemptStore } from "@/lib/db/envelope-attempt-store";
import { EnvelopeQuarantineStore } from "@/lib/db/envelope-quarantine-store";
import { GroupStore } from "@/lib/db/group-store";
import { MessageStore } from "@/lib/db/message-store";
import { MigrationRunner } from "@/lib/db/migration-runner";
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

    const convId = randomUUID();
    const peerUserId = randomUUID();
    const peerDeviceId = randomUUID();
    const groupId = randomUUID();
    const memberUserId = randomUUID();
    const msgId = randomUUID();
    const clientId = randomUUID();
    const serverEnvId = randomUUID();
    const attachmentId = randomUUID();
    const now = Date.now();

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
    });

    // Execute real store query paths (hot local paths).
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
