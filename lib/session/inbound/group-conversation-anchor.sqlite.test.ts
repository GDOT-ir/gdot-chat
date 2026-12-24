/**
 * Group messages and the 1:1 conversations table, on a real SQLite engine.
 *
 * messages.conversation_id references conversations(id). The incoming-group path used to write a
 * conversations row with id = group id and peer_user_id = the sender, which failed with
 * UNIQUE(peer_user_id) when that sender already had a 1:1 chat (and otherwise showed the group as
 * a fake 1:1 chat). Now group messages get a neutral "anchor" row (peer_user_id "group:<id>").
 *
 * The sqlite3 CLI runs each statement on its own connection, so foreign keys are switched on
 * inside a trigger (always enforced while it runs) to behave like the app (PRAGMA foreign_keys=ON).
 * Fresh database, users and groups per test.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { bytesToBase64 } from "@/lib/crypto/encoding";
import { ConversationStore, isGroupAnchor } from "@/lib/db/conversation-store";
import { MemoryEnvelopeAttemptStore, MemorySessionResetCooldownStore } from "@/lib/db/envelope-attempt-store";
import { MemoryEnvelopeQuarantineStore } from "@/lib/db/envelope-quarantine-store";
import { GroupStore } from "@/lib/db/group-store";
import { LATEST_MIGRATION_VERSION, MigrationRunner } from "@/lib/db/migration-runner";
import { MessageStore } from "@/lib/db/message-store";
import type { LocalMessage } from "@/lib/db/types";
import { MediaTransferService } from "@/lib/media/media-transfer";
import { serializeMediaPayload, serializeTextPayload } from "@/lib/protocol/payload";
import { InboundEnvelopeProcessor } from "@/lib/session/inbound/inbound-envelope-processor";
import { SqliteCliDatabase } from "@/lib/test/sqlite-cli-database";
import { useMediaStore } from "@/stores/media-store";

const hasSqlite = (() => {
  try {
    execFileSync("sqlite3", ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const open: SqliteCliDatabase[] = [];
afterEach(async () => {
  for (const db of open.splice(0)) await db.deleteDatabase();
});

async function freshDb(upTo?: number) {
  const db = new SqliteCliDatabase();
  open.push(db);
  await db.open();
  await new MigrationRunner().runMigrations(db, upTo === undefined ? {} : { upTo });
  // Enforce the messages → conversations foreign key like the app does.
  await db.run(
    "CREATE TRIGGER IF NOT EXISTS test_fk_messages BEFORE INSERT ON messages WHEN NOT EXISTS (SELECT 1 FROM conversations WHERE id = NEW.conversation_id) BEGIN SELECT RAISE(ABORT, 'FOREIGN KEY constraint failed'); END",
  );
  return db;
}

async function addGroup(db: SqliteCliDatabase) {
  const id = randomUUID();
  await new GroupStore(db).upsertGroup({
    id,
    encryptedMetadata: null,
    createdByUserId: randomUUID(),
    createdAt: Date.now(),
    myRole: "member",
    lastMessagePreview: "",
    lastMessageAt: 0,
    unreadCount: 0,
  });
  return id;
}

async function addDirectChat(db: SqliteCliDatabase, peerUserId: string) {
  const id = randomUUID();
  await new ConversationStore(db).upsert({
    id,
    peerUserId,
    peerUsername: "bob",
    peerDeviceId: randomUUID(),
    lastMessagePreview: "1:1 preview",
    lastMessageAt: 1000,
    unreadCount: 2,
  });
  return id;
}

function processor(db: SqliteCliDatabase, plaintexts: Map<string, string>, media = false) {
  const acked: string[] = [];
  const messageStore = new MessageStore(db);
  const conversationStore = new ConversationStore(db);
  const mediaTransfer = media
    ? new MediaTransferService(
        { getStatus: async () => ({ status: "ready", sizeBytes: 4096, chunkSizeBytes: 4096, chunkCount: 1 }) } as never,
        messageStore,
        new (class {
          rows = new Map<string, unknown>();
          async get(id: string) { return (this.rows.get(id) as never) ?? null; }
          async upsert(r: { attachmentId: string }) { this.rows.set(r.attachmentId, r); }
          async updateTransfer() {}
        })() as never,
        conversationStore,
        { getLocalIdentity: async () => null } as never,
        async () => ({ envelopeId: randomUUID() }),
      )
    : null;
  const p = new InboundEnvelopeProcessor({
    messagesApi: { ack: async (id: string) => void acked.push(id) } as never,
    signalService: { decryptIncoming: async () => "", getIdentityTrust: async () => ({ keyChanged: false }) } as never,
    messageStore,
    conversationStore,
    reactionStore: { apply: async () => [], listForMessage: async () => [] } as never,
    quarantineStore: new MemoryEnvelopeQuarantineStore(),
    attemptStore: new MemoryEnvelopeAttemptStore(),
    sessionResetApi: { request: async () => undefined } as never,
    sessionResetCooldown: new MemorySessionResetCooldownStore(),
    mediaTransfer,
    isDbReady: () => true,
    groupStore: new GroupStore(db),
    decryptGroupCiphertext: async ({ ciphertextBase64 }: { ciphertextBase64: string }) => ({
      text: plaintexts.get(ciphertextBase64) ?? "",
    }),
  } as never);
  return { p, acked, messageStore, conversationStore };
}

function groupEnvelope(groupId: string, senderUserId: string, plaintext: string, plaintexts: Map<string, string>) {
  const ct = bytesToBase64(new TextEncoder().encode(randomUUID()));
  plaintexts.set(ct, plaintext);
  return {
    id: randomUUID(),
    groupId,
    senderUserId,
    senderDeviceId: randomUUID(),
    messageType: 4,
    ciphertextBase64: ct,
    createdAt: new Date().toISOString(),
  };
}

const groupMsg = (groupId: string, over: Partial<LocalMessage> = {}): LocalMessage => ({
  id: randomUUID(),
  clientId: randomUUID(),
  conversationId: groupId,
  direction: "outgoing",
  kind: "text",
  plaintext: "mine",
  status: "sent",
  senderDeviceId: randomUUID(),
  createdAt: Date.now(),
  ...over,
});

describe.skipIf(!hasSqlite)("group messages vs conversations (sqlite)", () => {
  // No network in this test: received media waits for a manual download.
  beforeEach(() => useMediaStore.setState({ autoDownloadPolicy: "never" }));

  it("reproduces the old conflict: a conversations row keyed by the sender fails when the sender has a 1:1 chat", async () => {
    const db = await freshDb();
    const bob = randomUUID();
    await addDirectChat(db, bob);
    const groupId = await addGroup(db);
    await expect(
      db.run(
        "INSERT INTO conversations (id, peer_user_id, peer_username, peer_device_id) VALUES (?, ?, 'x', 'y') ON CONFLICT(id) DO UPDATE SET peer_user_id = excluded.peer_user_id",
        [groupId, bob],
      ),
    ).rejects.toThrow(/UNIQUE/);
  });

  it("a group message needs a parent row (foreign key), and the store creates the neutral anchor", async () => {
    const db = await freshDb();
    const groupId = await addGroup(db);
    await expect(
      db.run(
        "INSERT INTO messages (id, client_id, conversation_id, direction, plaintext, status, sender_device_id, created_at) VALUES (?, ?, ?, 'incoming', 'x', 'delivered', 'd', 1)",
        [randomUUID(), randomUUID(), groupId],
      ),
    ).rejects.toThrow(/FOREIGN KEY/);
    await new MessageStore(db).insert(groupMsg(groupId));
    const row = await new ConversationStore(db).getById(groupId);
    expect(row && isGroupAnchor(row)).toBe(true);
  });

  it("incoming group text from a member who has a 1:1 chat is stored; the 1:1 chat is untouched", async () => {
    const db = await freshDb();
    const bob = randomUUID();
    const chat = await addDirectChat(db, bob);
    const groupId = await addGroup(db);
    const plaintexts = new Map<string, string>();
    const { p, acked, messageStore } = processor(db, plaintexts);
    const texts = ["g1 " + randomUUID(), "g2 " + randomUUID()];
    for (const text of texts) {
      const env = groupEnvelope(groupId, bob, serializeTextPayload(text, randomUUID()), plaintexts);
      await p.processEnvelope(env);
      expect(acked).toContain(env.id);
    }
    const stored = await messageStore.listByConversation(groupId, 50);
    expect(stored.map((m) => m.plaintext).sort()).toEqual([...texts].sort());
    const conv = await new ConversationStore(db).getById(chat);
    expect(conv).toMatchObject({ peerUserId: bob, lastMessagePreview: "1:1 preview", unreadCount: 2 });
    expect((await messageStore.listByConversation(chat, 50)).length).toBe(0);
    expect((await new GroupStore(db).getGroup(groupId))?.lastMessagePreview).toBe(texts[1]);
    const anchor = await new ConversationStore(db).getById(groupId);
    expect(anchor && isGroupAnchor(anchor)).toBe(true);
  });

  it("incoming group text from a member without a 1:1 chat does not create a fake 1:1 chat", async () => {
    const db = await freshDb();
    const carol = randomUUID();
    const groupId = await addGroup(db);
    const plaintexts = new Map<string, string>();
    const { p } = processor(db, plaintexts);
    await p.processEnvelope(groupEnvelope(groupId, carol, serializeTextPayload("hello group", randomUUID()), plaintexts));
    expect(await new ConversationStore(db).getByPeer(carol)).toBeNull();
    const all = await new ConversationStore(db).listAll();
    expect(all.filter((c) => !isGroupAnchor(c))).toEqual([]);
  });

  it("incoming group media from a member who has a 1:1 chat is stored without touching the 1:1 chat", async () => {
    const db = await freshDb();
    const bob = randomUUID();
    const chat = await addDirectChat(db, bob);
    const groupId = await addGroup(db);
    const plaintexts = new Map<string, string>();
    const { p, acked, messageStore } = processor(db, plaintexts, true);
    const attachmentId = randomUUID();
    const descriptor = serializeMediaPayload({
      v: 1,
      t: "media",
      algorithm: "A256GCM-CHUNKED-V1",
      attachmentId,
      kind: "voice",
      mimeType: "audio/mp4",
      size: 4096,
      chunkSize: 4096,
      chunkCount: 1,
      key: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      noncePrefix: "AAAAAAAAAAA",
      clientMessageId: randomUUID(),
    } as never);
    const env = groupEnvelope(groupId, bob, descriptor, plaintexts);
    await p.processEnvelope(env);
    expect(acked).toContain(env.id);
    const stored = await messageStore.listByConversation(groupId, 50);
    expect(stored.map((m) => m.kind)).toEqual(["voice"]);
    expect(await new ConversationStore(db).getById(chat)).toMatchObject({ lastMessagePreview: "1:1 preview", unreadCount: 2 });
  });

  it("migration 020 converts old anchors keyed by a sender and creates missing ones for groups with messages", async () => {
    const db = await freshDb(19);
    const bob = randomUUID();
    const chat = await addDirectChat(db, bob);
    const oldAnchorGroup = await addGroup(db);
    const noAnchorGroup = await addGroup(db);
    // Old behaviour: anchor with peer = sender (only possible when the sender had no 1:1 chat).
    const dave = randomUUID();
    await db.run("INSERT INTO conversations (id, peer_user_id, peer_username, peer_device_id) VALUES (?, ?, 'dave', ?)", [oldAnchorGroup, dave, randomUUID()]);
    // Databases from before foreign keys mattered could hold group messages without a parent row.
    await db.run("DROP TRIGGER IF EXISTS test_fk_messages");
    await db.run("PRAGMA foreign_keys = OFF");
    await db.run(
      "INSERT INTO messages (id, client_id, conversation_id, direction, plaintext, status, sender_device_id, created_at) VALUES (?, ?, ?, 'outgoing', 'x', 'sent', 'd', 1)",
      [randomUUID(), randomUUID(), noAnchorGroup],
    );
    await db.run("PRAGMA foreign_keys = ON");
    expect(LATEST_MIGRATION_VERSION).toBeGreaterThanOrEqual(20);
    await new MigrationRunner().runMigrations(db, {});
    const store = new ConversationStore(db);
    expect(isGroupAnchor((await store.getById(oldAnchorGroup))!)).toBe(true);
    expect(isGroupAnchor((await store.getById(noAnchorGroup))!)).toBe(true);
    expect(await store.getByPeer(dave)).toBeNull();
    expect((await store.getById(chat))?.peerUserId).toBe(bob);

  });
});
