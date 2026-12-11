/**
 * GC-15 schema test on a real SQLite engine: migration 018 lets local_attachments hold photos
 * and files (kind image / file, file name, encrypted-at-rest preview BLOB, "sent unchecked"
 * flag) and keeps every existing voice / video row unchanged. Fresh database and ids per test.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";

import { afterEach, describe, expect, it } from "vitest";

import { AttachmentStore } from "@/lib/db/attachment-store";
import { LATEST_MIGRATION_VERSION, MigrationRunner } from "@/lib/db/migration-runner";
import { MessageStore } from "@/lib/db/message-store";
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

async function freshDb(upTo?: number) {
  const db = new SqliteCliDatabase();
  open.push(db);
  await db.open();
  await new MigrationRunner().runMigrations(db, upTo === undefined ? {} : { upTo });
  return db;
}

async function insertConversationAndMessage(db: SqliteCliDatabase, kind: LocalMessage["kind"]) {
  const conversationId = randomUUID();
  await db.run(
    `INSERT INTO conversations (id, peer_user_id, peer_username, peer_device_id, last_message_preview, last_message_at, unread_count) VALUES (?, ?, ?, ?, '', 0, 0)`,
    [conversationId, randomUUID(), "peer", randomUUID()],
  );
  const m: LocalMessage = {
    id: randomUUID(),
    clientId: randomUUID(),
    conversationId,
    direction: "incoming",
    kind,
    plaintext: "",
    status: "delivered",
    senderDeviceId: randomUUID(),
    createdAt: Date.now(),
    attachmentId: randomUUID(),
  };
  await new MessageStore(db).insert(m);
  return m;
}

function row(m: LocalMessage, over: Partial<LocalAttachment> = {}): LocalAttachment {
  return {
    attachmentId: m.attachmentId!,
    messageId: m.id,
    kind: "image",
    mimeType: "image/jpeg",
    plainSizeBytes: 1234,
    width: 800,
    height: 600,
    chunkSize: 512,
    chunkCount: 3,
    mediaKey: new Uint8Array(32).map((_, i) => i + 1),
    noncePrefix: new Uint8Array(8).fill(9),
    localUri: `file:///gdot-media/${m.attachmentId}.genc`,
    transferState: "available",
    uploadedChunks: [],
    downloadedChunks: [0, 1, 2],
    createdAt: 1,
    updatedAt: 2,
    ...over,
  };
}

describe.skipIf(!hasSqlite)("migration 018 — photo and file attachments", () => {
  it("upgrading keeps existing voice / video rows unchanged", async () => {
    const db = await freshDb(17);
    const voice = await insertConversationAndMessage(db, "voice");
    const key = new Uint8Array(32).fill(5);
    await db.run(
      `INSERT INTO local_attachments (attachment_id, message_id, kind, mime_type, plain_size_bytes, duration_ms, chunk_size, chunk_count, media_key, nonce_prefix, local_uri, transfer_state, uploaded_chunks, downloaded_chunks, created_at, updated_at, group_id, at_rest_encrypted)
       VALUES (?, ?, 'voice', 'audio/mp4', 99, 1500, 64, 2, ?, ?, ?, 'available', '[0,1]', '[]', 10, 11, NULL, 1)`,
      [voice.attachmentId!, voice.id, key, new Uint8Array(8).fill(1), "file:///gdot-media/v.genc"],
    );
    // The old schema refuses photos.
    const photoMsg = await insertConversationAndMessage(db, "image");
    await expect(
      db.run(
        `INSERT INTO local_attachments (attachment_id, message_id, kind, mime_type, plain_size_bytes, chunk_size, chunk_count, media_key, nonce_prefix, transfer_state, created_at, updated_at) VALUES (?, ?, 'image', 'image/jpeg', 1, 1, 1, X'00', X'00', 'pending', 1, 1)`,
        [photoMsg.attachmentId!, photoMsg.id],
      ),
    ).rejects.toThrow();

    await new MigrationRunner().runMigrations(db);
    const v = await db.getFirst<{ version: number }>(`SELECT MAX(version) AS version FROM schema_migrations`);
    expect(v?.version).toBe(LATEST_MIGRATION_VERSION);

    const kept = await new AttachmentStore(db).get(voice.attachmentId!);
    expect(kept).toMatchObject({
      attachmentId: voice.attachmentId,
      messageId: voice.id,
      kind: "voice",
      mimeType: "audio/mp4",
      plainSizeBytes: 99,
      durationMs: 1500,
      chunkSize: 64,
      chunkCount: 2,
      localUri: "file:///gdot-media/v.genc",
      transferState: "available",
      uploadedChunks: [0, 1],
      atRestEncrypted: true,
    });
    expect(kept?.mediaKey).toEqual(key);
    expect(kept?.fileName).toBeUndefined();
    expect(kept?.thumbnail).toBeUndefined();
    expect(kept?.metadataUnchecked).toBeFalsy();
    const idx = await db.getAll<{ name: string }>(`SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='local_attachments' AND name NOT LIKE 'sqlite_%'`);
    expect(idx.map((i) => i.name).sort()).toEqual(["idx_local_attachments_message", "idx_local_attachments_state"]);
  });

  it("stores photos and files with name, preview and the unchecked flag; refuses unknown kinds", async () => {
    const db = await freshDb();
    const store = new AttachmentStore(db);
    const photo = await insertConversationAndMessage(db, "image");
    const thumb = new Uint8Array(700).map((_, i) => (i * 31) & 0xff);
    await store.upsert(row(photo, { fileName: "IMG_0001.jpg", thumbnail: thumb }));
    const file = await insertConversationAndMessage(db, "file");
    await store.upsert(row(file, { kind: "file", mimeType: "application/pdf", fileName: "O'Brien report (v2).pdf", metadataUnchecked: true, width: undefined, height: undefined }));

    const p = await store.get(photo.attachmentId!);
    expect(p?.kind).toBe("image");
    expect(p?.fileName).toBe("IMG_0001.jpg");
    expect(p?.thumbnail).toEqual(thumb);
    expect(p?.metadataUnchecked).toBeFalsy();
    const f = await store.getByMessageId(file.id);
    expect(f?.kind).toBe("file");
    expect(f?.fileName).toBe("O'Brien report (v2).pdf");
    expect(f?.metadataUnchecked).toBe(true);
    expect(f?.thumbnail).toBeUndefined();
    expect((await new MessageStore(db).getById(file.id))?.kind).toBe("file");

    const bad = await insertConversationAndMessage(db, "text");
    await expect(
      db.run(
        `INSERT INTO local_attachments (attachment_id, message_id, kind, mime_type, plain_size_bytes, chunk_size, chunk_count, media_key, nonce_prefix, transfer_state, created_at, updated_at) VALUES (?, ?, 'sticker', 'x', 1, 1, 1, X'00', X'00', 'pending', 1, 1)`,
        [bad.attachmentId!, bad.id],
      ),
    ).rejects.toThrow();
  });
});
