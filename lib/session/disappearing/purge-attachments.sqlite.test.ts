/**
 * GC-15: disappearing photos and files are removed completely from the real schema — the
 * attachment row with its preview (thumbnail BLOB) and file name, and the encrypted file plus any
 * temporary "open with" copy (through deleteAttachmentFiles → the media vault). The chat preview
 * falls back to the remaining message ("Photo" / "File"). 1:1 and group. Fresh database per test.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";

import { afterEach, describe, expect, it } from "vitest";

import { AttachmentStore } from "@/lib/db/attachment-store";
import { ConversationStore } from "@/lib/db/conversation-store";
import { GroupReceiptStore } from "@/lib/db/group-receipt-store";
import { GroupStore } from "@/lib/db/group-store";
import { MessageStore } from "@/lib/db/message-store";
import { MigrationRunner } from "@/lib/db/migration-runner";
import { OutboxStore } from "@/lib/db/outbox-store";
import { PendingOutgoingSendStore } from "@/lib/db/pending-outgoing-send-store";
import { ReactionStore } from "@/lib/db/reaction-store";
import type { LocalAttachment, LocalMessage } from "@/lib/db/types";
import { MediaBlobCacheStore } from "@/lib/media/media-blob-cache";
import { MediaPlaybackVault, MemoryVaultFileAccess } from "@/lib/media/media-playback-vault";
import { mediaPreviewLabel } from "@/lib/protocol/payload";
import { SqliteCliDatabase } from "@/lib/test/sqlite-cli-database";

import { DisappearingService } from "./disappearing-service";
import { SqlDisappearingStore } from "./disappearing-store";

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
  let now = 1_800_000_000_000 + Math.floor(Math.random() * 1e9);
  const files = new MemoryVaultFileAccess();
  const vault = new MediaPlaybackVault({ files });
  const s = {
    db,
    messages: new MessageStore(db),
    attachments: new AttachmentStore(db),
    conversations: new ConversationStore(db),
    groups: new GroupStore(db),
  };
  const me = { userId: randomUUID(), deviceId: randomUUID() };
  const svc = new DisappearingService({
    store: new SqlDisappearingStore(db),
    messageStore: s.messages,
    reactionStore: new ReactionStore(db),
    attachmentStore: s.attachments,
    conversationStore: s.conversations,
    groupStore: s.groups,
    outboxStore: new OutboxStore(db),
    mediaBlobCache: new MediaBlobCacheStore(db),
    pendingSends: new PendingOutgoingSendStore(db),
    groupReceiptStore: new GroupReceiptStore(db),
    deleteAttachmentFiles: async (row) => void (await vault.deleteAttachmentFiles(row)),
    checkpoint: async () => undefined,
    localIdentity: async () => me,
    now: () => now,
    setTimer: () => null,
    clearTimer: () => undefined,
  });
  return { ...s, svc, files, vault, me, advance: (ms: number) => void (now += ms), now: () => now };
}
type Rig = Awaited<ReturnType<typeof rig>>;

async function chat(r: Rig, isGroup: boolean) {
  const id = randomUUID();
  if (isGroup) {
    await r.groups.upsertGroup({ id, encryptedMetadata: null, createdByUserId: r.me.userId, createdAt: r.now(), myRole: "admin", lastMessagePreview: "", lastMessageAt: 0, unreadCount: 0 });
  } else {
    await r.conversations.upsert({ id, peerUserId: randomUUID(), peerUsername: "peer", peerDeviceId: randomUUID(), lastMessagePreview: "", lastMessageAt: 0, unreadCount: 0 });
  }
  return id;
}

async function mediaMessage(r: Rig, conversationId: string, isGroup: boolean, kind: "image" | "file", createdAt: number) {
  const m: LocalMessage = {
    id: randomUUID(),
    clientId: randomUUID(),
    conversationId,
    direction: "incoming",
    kind,
    plaintext: "",
    status: "available",
    senderDeviceId: randomUUID(),
    senderUserId: randomUUID(),
    serverEnvelopeId: randomUUID(),
    createdAt,
    attachmentId: randomUUID(),
  };
  const localUri = r.files.durableUri(m.attachmentId!);
  const a: LocalAttachment = {
    attachmentId: m.attachmentId!,
    messageId: m.id,
    kind,
    mimeType: kind === "image" ? "image/jpeg" : "application/pdf",
    fileName: kind === "image" ? `IMG_${randomUUID().slice(0, 4)}.jpg` : `report-${randomUUID().slice(0, 4)}.pdf`,
    thumbnail: kind === "image" ? new Uint8Array(400).fill(0xab) : undefined,
    plainSizeBytes: 3,
    chunkSize: 3,
    chunkCount: 1,
    mediaKey: new Uint8Array(32).fill(1),
    noncePrefix: new Uint8Array(8).fill(2),
    localUri,
    atRestEncrypted: true,
    transferState: "available",
    uploadedChunks: [],
    downloadedChunks: [0],
    createdAt,
    updatedAt: createdAt,
    ...(isGroup ? { groupId: conversationId } : {}),
  };
  await r.messages.insert(m);
  await r.attachments.upsert(a);
  await r.files.writeFileBytes(localUri, new Uint8Array([1, 2, 3]));
  // A temporary decrypted copy made for "open with" / save.
  const shareUri = await r.files.writeTmpNamedFile(a.attachmentId, a.fileName!, new Uint8Array([9, 9, 9]));
  return { m, a, shareUri };
}

describe.skipIf(!hasSqlite).each([
  { name: "1:1", isGroup: false },
  { name: "group", isGroup: true },
])("disappearing photos and files ($name)", ({ isGroup }) => {
  it("removes the row with its preview and name, the encrypted file and the temporary copy", async () => {
    const r = await rig();
    const id = await chat(r, isGroup);
    const kept = await mediaMessage(r, id, isGroup, "image", r.now() - 10_000);
    const photo = await mediaMessage(r, id, isGroup, "image", r.now());
    const file = await mediaMessage(r, id, isGroup, "file", r.now() + 1);
    for (const x of [photo, file]) {
      await r.svc.trackIncoming({ id: x.m.id, conversationId: id, isGroup }, 60, r.now());
    }
    expect(await r.svc.markDisplayed([photo.m.id, file.m.id])).toBe(2);

    r.advance(60_000);
    expect(await r.svc.sweep()).toBe(2);
    for (const x of [photo, file]) {
      const left = await r.db.getFirst<{ n: number }>(
        `SELECT COUNT(*) AS n FROM local_attachments WHERE attachment_id = ? OR message_id = ? OR thumbnail IS NOT NULL AND message_id = ?`,
        [x.a.attachmentId, x.m.id, x.m.id],
      );
      expect(left?.n).toBe(0);
      expect(r.files.durable.has(x.a.localUri!)).toBe(false);
      expect(r.files.tmp.has(x.shareUri)).toBe(false);
      expect(await r.messages.getById(x.m.id)).toBeNull();
    }
    // The message without a timer keeps its preview, name and files.
    const k = await r.attachments.get(kept.a.attachmentId);
    expect(k?.thumbnail).toEqual(kept.a.thumbnail);
    expect(k?.fileName).toBe(kept.a.fileName);
    expect(r.files.durable.has(kept.a.localUri!)).toBe(true);
    const preview = isGroup ? (await r.groups.getGroup(id))!.lastMessagePreview : (await r.conversations.getById(id))!.lastMessagePreview;
    expect(preview).toBe(mediaPreviewLabel("image"));
  });
});
