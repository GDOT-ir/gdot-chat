/**
 * Same stale-attachment scenario against the REAL schema and SQL (all migrations, AttachmentStore
 * over the sqlite3 CLI), 1:1 and group. Fresh database and fresh ids per test.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";

import { afterEach, describe, expect, it } from "vitest";

import { loadAttachmentsFor } from "@/lib/chat/load-attachments";
import { localMessageToUi } from "@/lib/chat/local-message-ui";
import { AttachmentStore } from "@/lib/db/attachment-store";
import { ConversationStore } from "@/lib/db/conversation-store";
import { MessageStore } from "@/lib/db/message-store";
import { MigrationRunner } from "@/lib/db/migration-runner";
import type { LocalAttachment, LocalMessage } from "@/lib/db/types";
import { SqliteCliDatabase } from "@/lib/test/sqlite-cli-database";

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

async function rig() {
  const db = new SqliteCliDatabase();
  open.push(db);
  await db.open();
  await new MigrationRunner().runMigrations(db);
  return { db, store: new AttachmentStore(db), conversations: new ConversationStore(db), messages: new MessageStore(db) };
}

function row(over: Partial<LocalAttachment>): LocalAttachment {
  return {
    attachmentId: randomUUID(),
    messageId: randomUUID(),
    kind: "video",
    mimeType: "video/mp4",
    plainSizeBytes: 4096,
    chunkSize: 1024,
    chunkCount: 4,
    mediaKey: new Uint8Array(32).fill(9),
    noncePrefix: new Uint8Array(8).fill(5),
    transferState: "uploading",
    uploadedChunks: [],
    downloadedChunks: [],
    createdAt: 10,
    updatedAt: 10,
    ...over,
  };
}

function msg(a: LocalAttachment): LocalMessage {
  return {
    id: a.messageId,
    clientId: randomUUID(),
    conversationId: randomUUID(),
    direction: "outgoing",
    kind: "video",
    plaintext: "",
    status: "sent",
    senderDeviceId: randomUUID(),
    createdAt: 20,
    attachmentId: a.attachmentId,
  };
}

describe.skipIf(!hasSqlite).each([
  ["1:1", undefined],
  ["group", randomUUID()],
])("loadAttachmentsFor over real SQL (%s)", (_label, groupId) => {
  it("an outgoing video moves from the plaintext recording to the encrypted file without a reload of the screen state", async () => {
    const { store, conversations, messages } = await rig();
    const plain = `file:///data/user/0/app/cache/Camera/${randomUUID()}.mp4`;
    const a = row({ localUri: plain, sourceUri: plain, atRestEncrypted: false, groupId });
    const m = msg(a);
    await conversations.upsert({
      id: m.conversationId,
      peerUserId: randomUUID(),
      peerUsername: "peer",
      peerDeviceId: m.senderDeviceId,
      lastMessagePreview: "",
      lastMessageAt: 0,
      unreadCount: 0,
    });
    await messages.insert(m);
    await store.upsert(a);
    const registered = new Set<string>();
    const vault = {
      registerForPlayback: async (r: LocalAttachment) => {
        registered.add(r.attachmentId);
        return true;
      },
    };

    const first = await loadAttachmentsFor([m], store, {}, vault);
    expect(localMessageToUi(m, "peer", [], first[a.attachmentId]).mediaUri).toBe(plain);
    expect(registered.size).toBe(0);

    const genc = `file:///data/user/0/app/files/gdot-media/${a.attachmentId}.genc`;
    await store.upsert({
      ...a,
      localUri: genc,
      sourceUri: undefined,
      atRestEncrypted: true,
      transferState: "available",
      updatedAt: 99,
    });

    const second = await loadAttachmentsFor([m], store, first, vault);
    const ui = localMessageToUi(m, "peer", [], second[a.attachmentId]);
    expect(ui.encryptedPlayback).toBe(true);
    expect(ui.mediaUri).toBeUndefined();
    expect(second[a.attachmentId]?.localUri).toBe(genc);
    expect(second[a.attachmentId]?.groupId).toBe(groupId);
    expect(registered.has(a.attachmentId)).toBe(true);
  });
});
