/**
 * PERF-26, PERF-27, and Option 2 query-plan sweep migration tests (migration 037).
 * Verifies clean upgrade from schema 36 -> 37 on seeded data, idempotency, index usage via
 * EXPLAIN QUERY PLAN, and functional correctness of every affected store query.
 */
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { SqlBlockedSenderStore } from "@/lib/db/blocked-sender-store";
import { ConversationStore } from "@/lib/db/conversation-store";
import { GroupStore } from "@/lib/db/group-store";
import { MeshRelayStore } from "@/lib/db/mesh-relay-store";
import { MessageStore } from "@/lib/db/message-store";
import { LATEST_MIGRATION_VERSION, MigrationRunner } from "@/lib/db/migration-runner";
import { OutboxStore } from "@/lib/db/outbox-store";
import { SqliteCliDatabase } from "@/lib/test/sqlite-cli-database";

type PlanRow = { id: number; parent: number; notused: number; detail: string };

const open: SqliteCliDatabase[] = [];
afterEach(async () => {
  for (const db of open.splice(0)) await db.deleteDatabase();
});

async function planText(db: SqliteCliDatabase, sql: string, params: unknown[] = []): Promise<string> {
  const rows = await db.getAll<PlanRow>(`EXPLAIN QUERY PLAN ${sql}`, params as never);
  return rows.map((r) => r.detail).join(" | ");
}

describe("migration 037 — PERF-26, PERF-27, and Option 2 sweep indexes", () => {
  it("upgrades cleanly from migration 36 to 37 preserving seeded data and stays idempotent", async () => {
    expect(LATEST_MIGRATION_VERSION).toBeGreaterThanOrEqual(37);
    const db = new SqliteCliDatabase();
    open.push(db);
    await db.open();
    const runner = new MigrationRunner();
    await runner.runMigrations(db, { upTo: 36 });

    const convStore = new ConversationStore(db);
    const msgStore = new MessageStore(db);
    const groupStore = new GroupStore(db);
    const blockedStore = new SqlBlockedSenderStore(db);
    const outboxStore = new OutboxStore(db);
    const meshStore = new MeshRelayStore(db);

    const convId = randomUUID();
    const peerUserId = randomUUID();
    const peerDeviceId = randomUUID();
    const activeGroupId = randomUUID();
    const leftGroupId = randomUUID();
    const msgWithEnvId = randomUUID();
    const msgWithoutEnvId = randomUUID();
    const envId = randomUUID();
    const now = Date.now();

    await convStore.upsert({
      id: convId,
      peerUserId,
      peerUsername: "alice",
      peerDeviceId,
      lastMessagePreview: "hi",
      lastMessageAt: now,
      unreadCount: 0,
    });
    await msgStore.insert({
      id: msgWithEnvId,
      conversationId: convId,
      senderUserId: peerUserId,
      senderDeviceId: peerDeviceId,
      direction: "incoming",
      kind: "text",
      plaintext: "with envelope",
      clientId: randomUUID(),
      serverEnvelopeId: envId,
      status: "delivered",
      createdAt: now,
    });
    await msgStore.insert({
      id: msgWithoutEnvId,
      conversationId: convId,
      senderUserId: peerUserId,
      senderDeviceId: peerDeviceId,
      direction: "outgoing",
      kind: "text",
      plaintext: "without envelope",
      clientId: randomUUID(),
      status: "sent",
      createdAt: now + 1,
    });
    for (const gid of [activeGroupId, leftGroupId]) {
      await groupStore.upsertGroup({
        id: gid,
        encryptedMetadata: null,
        createdByUserId: peerUserId,
        createdAt: now,
        myRole: "member",
        lastMessagePreview: "",
        lastMessageAt: now,
        unreadCount: 0,
      });
    }
    await groupStore.upsertMember({
      groupId: activeGroupId,
      userId: peerUserId,
      username: "alice",
      role: "member",
      joinedAt: now,
      leftAt: null,
    });
    await groupStore.upsertMember({
      groupId: leftGroupId,
      userId: peerUserId,
      username: "alice",
      role: "member",
      joinedAt: now,
      leftAt: now + 10,
    });
    await blockedStore.block({
      senderUserId: peerUserId.toUpperCase(),
      senderDeviceId: peerDeviceId.toUpperCase(),
      senderUsername: "BlockedPeer",
      blockedAtMs: now,
    });
    const receiptedId = randomUUID();
    const pendingId = randomUUID();
    // Pre-v42 schema (v36) predates migration 042's message_outbox.status column.
    await db.run(
      `INSERT INTO message_outbox (
         client_message_id, local_message_id, conversation_id, peer_user_id, peer_device_id,
         plaintext, created_at, expires_at, resend_count, last_resent_at, receipted_at,
         payload_kind, media_attachment_id, media_blob_cached, group_id
       ) VALUES (?,?,?,?,?,?,?,?,0,NULL,NULL,'text',NULL,0,NULL)`,
      [receiptedId, msgWithoutEnvId, convId, peerUserId, peerDeviceId, "done", now, now + 60_000],
    );
    await outboxStore.markReceipted(receiptedId, now + 5);
    await db.run(
      `INSERT INTO message_outbox (
         client_message_id, local_message_id, conversation_id, peer_user_id, peer_device_id,
         plaintext, created_at, expires_at, resend_count, last_resent_at, receipted_at,
         payload_kind, media_attachment_id, media_blob_cached, group_id
       ) VALUES (?,?,?,?,?,?,?,?,0,NULL,NULL,'text',NULL,0,NULL)`,
      [pendingId, msgWithoutEnvId, convId, peerUserId, peerDeviceId, "pending", now, now + 60_000],
    );
    await meshStore.upsertMediaTransfer({
      transferId: randomUUID(),
      direction: "outgoing",
      peerId: peerDeviceId,
      filePath: "/tmp/a.genc",
      fileSha256: "abc",
      totalBytes: 100,
      chunkSize: 50,
      totalChunks: 2,
      ackedBitmap: "",
      activeTransport: "lan",
      state: "transferring",
      updatedAt: now,
    });
    await meshStore.upsertMediaTransfer({
      transferId: randomUUID(),
      direction: "incoming",
      peerId: peerDeviceId,
      filePath: "/tmp/b.genc",
      fileSha256: "def",
      totalBytes: 100,
      chunkSize: 50,
      totalChunks: 2,
      ackedBitmap: "0-1",
      activeTransport: "lan",
      state: "completed",
      updatedAt: now,
    });

    // Upgrade 36 -> latest and re-run to confirm idempotency.
    await runner.runMigrations(db);
    await runner.runMigrations(db);

    const ver = await db.getFirst<{ v: number }>("SELECT MAX(version) AS v FROM schema_migrations");
    expect(ver?.v).toBe(LATEST_MIGRATION_VERSION);

    // Assert every new index exists and is used in EXPLAIN QUERY PLAN.
    expect(
      await planText(db, "SELECT * FROM messages WHERE server_envelope_id = ?", [envId]),
    ).toContain("idx_messages_server_envelope_id");

    expect(
      await planText(
        db,
        "SELECT m.group_id FROM local_group_members m LEFT JOIN group_member_auth a ON a.group_id = m.group_id AND a.user_id = m.user_id WHERE m.user_id = ? AND m.left_at IS NULL AND COALESCE(a.auth_state, 'legacy') <> 'quarantine'",
        [peerUserId],
      ),
    ).toContain("idx_local_group_members_user_active");

    const blockedPlan = await planText(
      db,
      "SELECT 1 AS found FROM blocked_senders WHERE sender_key = ? OR LOWER(sender_user_id) = ? OR sender_key = ? OR LOWER(sender_device_id) = ? LIMIT 1",
      [`user:${peerUserId}`, peerUserId, `device:${peerDeviceId}`, peerDeviceId],
    );
    expect(blockedPlan).toContain("MULTI-INDEX OR");
    expect(blockedPlan).toContain("idx_blocked_senders_user_lower");
    expect(blockedPlan).toContain("idx_blocked_senders_device_lower");

    expect(
      await planText(db, "DELETE FROM message_outbox WHERE receipted_at IS NOT NULL"),
    ).toContain("idx_message_outbox_receipted");

    expect(
      await planText(
        db,
        "SELECT COUNT(*) AS cnt FROM mesh_media_transfers WHERE state IN ('pending', 'transferring', 'paused')",
      ),
    ).toContain("idx_mesh_media_transfers_state");

    // Functional assertions against migrated seeded data.
    expect((await msgStore.getByServerEnvelopeId(envId))?.id).toBe(msgWithEnvId);
    expect(await msgStore.getByServerEnvelopeId(randomUUID())).toBeNull();
    expect(await groupStore.listActiveGroupIdsForMember(peerUserId)).toEqual([activeGroupId]);
    expect(await blockedStore.isBlocked({ senderUserId: peerUserId.toLowerCase() })).toBe(true);
    expect(await blockedStore.isBlocked({ senderDeviceId: peerDeviceId.toLowerCase() })).toBe(true);
    expect(await blockedStore.isBlocked({ senderUserId: randomUUID() })).toBe(false);
    expect(await outboxStore.purgeReceipted()).toBe(1);
    expect(await outboxStore.get(pendingId)).not.toBeNull();
    expect(await outboxStore.get(receiptedId)).toBeNull();
    expect((await meshStore.getStats(now)).activeMediaTransfers).toBe(1);
    expect(await meshStore.listMediaTransfers("transferring")).toHaveLength(1);
  });
});
