/**
 * P2-02 (Option 2): Unit + real SQLite tests for time-bucket cryptographic key-shredding,
 * PII-free sidecar manifest, FTS/preview non-leakage, markDisplayed re-sealing, media/temp
 * file registration, notification cleanup, and bounded pre-lock sweeps.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";

import { afterEach, describe, expect, it, vi } from "vitest";

import { AttachmentStore } from "@/lib/db/attachment-store";
import { ConversationStore } from "@/lib/db/conversation-store";
import { GroupReceiptStore } from "@/lib/db/group-receipt-store";
import { GroupStore } from "@/lib/db/group-store";
import { MessageStore } from "@/lib/db/message-store";
import { MigrationRunner } from "@/lib/db/migration-runner";
import { ReactionStore } from "@/lib/db/reaction-store";
import { sqlcipherPostKeyPragmas } from "@/lib/db/sqlcipher-open-pragmas";
import type { LocalAttachment, LocalMessage } from "@/lib/db/types";
import { SqliteCliDatabase } from "@/lib/test/sqlite-cli-database";

import { DisappearingService } from "./disappearing-service";
import { SqlDisappearingStore } from "./disappearing-store";
import {
  bucketForExpiry,
  EXP_SEAL_PREFIX,
  extractSealedBucketId,
  generateBucketKey,
  isSealedExpiringText,
  sealExpiringText,
  unsealExpiringText,
} from "./ephemeral-bucket-cipher";
import { ExpiryReaperManifest, MemoryExpiryManifestStorage } from "./expiry-reaper-manifest";

const hasSqlite = (() => {
  try {
    execFileSync("sqlite3", ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const openDbs: SqliteCliDatabase[] = [];
afterEach(async () => {
  for (const db of openDbs.splice(0)) await db.deleteDatabase();
});

describe("ephemeral-bucket-cipher", () => {
  it("seals and unseals UTF-8/Persian text, binds contextId AAD, and preserves legacy unsealed text", () => {
    const key = generateBucketKey();
    const win = bucketForExpiry(1_800_000_012_345, 60_000);
    expect(win.expiresAtMs).toBeGreaterThanOrEqual(1_800_000_012_345);
    expect(win.expiresAtMs % 60_000).toBe(0);

    const secret = "سلام دنیا — top secret disappearing note!";
    const sealed = sealExpiringText(secret, key, win.bucketId, "msg-1");
    expect(isSealedExpiringText(sealed)).toBe(true);
    expect(sealed.startsWith(EXP_SEAL_PREFIX)).toBe(true);
    expect(sealed).not.toContain(secret);
    expect(extractSealedBucketId(sealed)).toBe(win.bucketId);

    const ok = unsealExpiringText(sealed, (id) => (id === win.bucketId ? key : null), "msg-1");
    expect(ok).toEqual({ ok: true, plaintext: secret, sealed: true, bucketId: win.bucketId });

    // AAD prevents transplanting ciphertext to another message row.
    const wrongRow = unsealExpiringText(sealed, () => key, "msg-2");
    expect(wrongRow).toEqual({ ok: false, shredded: true, bucketId: win.bucketId });

    // Missing/shredded bucket key returns shredded without throwing.
    const shredded = unsealExpiringText(sealed, () => null, "msg-1");
    expect(shredded).toEqual({ ok: false, shredded: true, bucketId: win.bucketId });

    // Legacy unsealed text passes through transparently.
    const legacy = unsealExpiringText("plain legacy message", () => null, "msg-legacy");
    expect(legacy).toEqual({ ok: true, plaintext: "plain legacy message", sealed: false });
  });

  it("keeps PRAGMA secure_delete = ON in SQLCipher open pragmas", () => {
    expect(sqlcipherPostKeyPragmas(5000)).toContain("PRAGMA secure_delete = ON");
  });
});

describe.skipIf(!hasSqlite)("P2-02 key-shredding & background cleanup (SQLite)", () => {
  async function createRig() {
    const db = new SqliteCliDatabase();
    openDbs.push(db);
    await db.open();
    await new MigrationRunner().runMigrations(db);
    let now = 1_800_000_000_000;
    const storage = new MemoryExpiryManifestStorage("/app/files/expiry-reaper-manifest.json");
    const manifest = new ExpiryReaperManifest({ storage, bucketWindowMs: 60_000, now: () => now });
    const messages = new MessageStore(db, manifest);
    const conversations = new ConversationStore(db, manifest);
    const groups = new GroupStore(db, manifest);
    const reactions = new ReactionStore(db);
    const attachments = new AttachmentStore(db);
    const groupReceipts = new GroupReceiptStore(db);
    const cancelNotifications = vi.fn().mockResolvedValue(true);
    const deleteAttachmentFiles = vi.fn().mockResolvedValue(undefined);
    const checkpoint = vi.fn().mockResolvedValue(undefined);
    const disappearing = new DisappearingService({
      store: new SqlDisappearingStore(db),
      messageStore: messages,
      reactionStore: reactions,
      attachmentStore: attachments,
      conversationStore: conversations,
      groupStore: groups,
      groupReceiptStore: groupReceipts,
      deleteAttachmentFiles,
      checkpoint,
      manifest,
      cancelNotifications,
      durableUriForAttachment: (aid) => `/app/files/gdot-media/${aid}.genc`,
      localIdentity: async () => ({ userId: "me", deviceId: "dev-1" }),
      now: () => now,
    });
    return {
      db,
      storage,
      manifest,
      messages,
      conversations,
      groups,
      attachments,
      disappearing,
      cancelNotifications,
      deleteAttachmentFiles,
      checkpoint,
      getNow: () => now,
      advance: (ms: number) => {
        now += ms;
      },
    };
  }

  it("seals disappearing messages & previews, blocks FTS leaks, and cryptographically erases on background key shred", async () => {
    const r = await createRig();
    const convId = randomUUID();
    await r.conversations.upsert({
      id: convId,
      peerUserId: "peer-alice",
      peerUsername: "alice_secret_name",
      peerDeviceId: "dev-peer",
      lastMessagePreview: "",
      lastMessageAt: r.getNow(),
      unreadCount: 0,
    });

    // Insert a normal non-expiring message first.
    const keepMsg: LocalMessage = {
      id: randomUUID(),
      clientId: randomUUID(),
      conversationId: convId,
      direction: "outgoing",
      kind: "text",
      plaintext: "ordinary persistent message",
      status: "sent",
      senderDeviceId: "dev-1",
      createdAt: r.getNow(),
    };
    await r.messages.insert(keepMsg);

    // Insert an expiring outgoing message (60s TTL).
    const secretText = "burn-after-reading-alpha-9911";
    const expMsg: LocalMessage = {
      id: randomUUID(),
      clientId: randomUUID(),
      conversationId: convId,
      direction: "outgoing",
      kind: "text",
      plaintext: secretText,
      status: "sent",
      senderDeviceId: "dev-1",
      createdAt: r.getNow() + 10,
    };
    await r.messages.insert(expMsg);
    await r.disappearing.trackOutgoing({ id: expMsg.id, conversationId: convId, isGroup: false }, 60, r.getNow());
    const sealedPreview = await r.disappearing.sealPreviewIfExpiring(convId, secretText, expMsg.id);
    const cBefore = (await r.conversations.getById(convId))!;
    await r.conversations.upsert({ ...cBefore, lastMessagePreview: sealedPreview, lastMessageAt: expMsg.createdAt });

    // 1. Raw SQLite rows hold sealed ciphertext — zero plaintext in DB or FTS.
    const rawRow = await r.db.getFirst<{ plaintext: string }>("SELECT plaintext FROM messages WHERE id = ?", [expMsg.id]);
    expect(rawRow?.plaintext.startsWith(EXP_SEAL_PREFIX)).toBe(true);
    expect(rawRow?.plaintext).not.toContain(secretText);
    const rawConv = await r.db.getFirst<{ last_message_preview: string }>("SELECT last_message_preview FROM conversations WHERE id = ?", [convId]);
    expect(rawConv?.last_message_preview.startsWith(EXP_SEAL_PREFIX)).toBe(true);
    expect(rawConv?.last_message_preview).not.toContain(secretText);

    // FTS search for the expiring secret returns nothing (no FTS plaintext leak).
    const ftsHits = await r.messages.searchMessages({ query: "burn-after-reading" });
    expect(ftsHits).toHaveLength(0);
    // Normal persistent message remains searchable.
    const normalHits = await r.messages.searchMessages({ query: "ordinary persistent" });
    expect(normalHits.map((m) => m.id)).toEqual([keepMsg.id]);

    // 2. PII-free manifest invariant: no plaintext, no username, no convId.
    expect(r.storage.raw).toBeTruthy();
    expect(r.storage.raw!).not.toContain(secretText);
    expect(r.storage.raw!).not.toContain("alice_secret_name");
    expect(r.storage.raw!).not.toContain(convId);

    // 3. While unexpired, transparent unsealing returns the real plaintext and preview.
    const liveList = await r.messages.listByConversation(convId, 20);
    expect(liveList.map((m) => m.plaintext)).toEqual([keepMsg.plaintext, secretText]);
    expect((await r.conversations.getById(convId))?.lastMessagePreview).toBe(secretText);

    // 4. Simulate app closed: time passes and native background reaper shreds the expired bucket on disk.
    r.advance(120_000);
    const parsed = JSON.parse(r.storage.raw!);
    for (const [id, entry] of Object.entries(parsed.buckets as Record<string, { expiresAtMs: number }>)) {
      if (entry.expiresAtMs <= r.getNow()) delete parsed.buckets[id];
    }
    r.storage.raw = JSON.stringify(parsed);
    await r.manifest.reload();

    // Even BEFORE sweep() deletes the SQLite row, the shredded message is cryptographically erased!
    const afterShredList = await r.messages.listByConversation(convId, 20);
    expect(afterShredList.map((m) => m.id)).toEqual([keepMsg.id]);
    const singleAfterShred = await r.messages.getById(expMsg.id);
    expect(singleAfterShred?.plaintext).toBe("");
    expect((await r.conversations.getById(convId))?.lastMessagePreview).toBe("");

    // 5. Unlock sweep removes dead row, refreshes preview to persistent message, and clears notifications.
    const removed = await r.disappearing.start();
    expect(removed).toBe(1);
    expect(r.cancelNotifications).toHaveBeenCalled();
    expect(r.checkpoint).toHaveBeenCalled();
    expect(await r.messages.getById(expMsg.id)).toBeNull();
    expect((await r.conversations.getById(convId))?.lastMessagePreview).toBe(keepMsg.plaintext);
  });

  it("re-seals incoming group messages into shorter bucket on markDisplayed and registers media/temp files", async () => {
    const r = await createRig();
    const groupId = randomUUID();
    await r.groups.upsertGroup({
      id: groupId,
      encryptedMetadata: null,
      createdByUserId: "me",
      createdAt: r.getNow(),
      myRole: "admin",
      lastMessagePreview: "",
      lastMessageAt: r.getNow(),
      unreadCount: 0,
    });

    const msgId = randomUUID();
    const attId = randomUUID();
    await r.messages.insert({
      id: msgId,
      clientId: randomUUID(),
      conversationId: groupId,
      direction: "incoming",
      kind: "text",
      plaintext: "group-incoming-secret",
      status: "delivered",
      senderDeviceId: "dev-2",
      createdAt: r.getNow(),
      attachmentId: attId,
    });
    const att: LocalAttachment = {
      attachmentId: attId,
      messageId: msgId,
      kind: "file",
      mimeType: "application/pdf",
      plainSizeBytes: 100,
      chunkSize: 65536,
      chunkCount: 1,
      mediaKey: new Uint8Array(32),
      noncePrefix: new Uint8Array(8),
      transferState: "ready",
      uploadedChunks: [0],
      downloadedChunks: [0],
      atRestEncrypted: true,
      localUri: `/app/files/gdot-media/${attId}.genc`,
      createdAt: r.getNow(),
      updatedAt: r.getNow(),
    };
    await r.attachments.upsert(att);

    // Incoming arrives with 60s timer (initially capped at 4 weeks).
    await r.disappearing.trackIncoming({ id: msgId, conversationId: groupId, isGroup: true }, 60, r.getNow());
    const rawInitial = await r.db.getFirst<{ plaintext: string }>("SELECT plaintext FROM messages WHERE id = ?", [msgId]);
    const initialBucket = extractSealedBucketId(rawInitial!.plaintext)!;
    expect(Number(initialBucket)).toBeGreaterThan(r.getNow() + 86_400_000);

    // Register a share-temp copy for this expiring attachment.
    await r.disappearing.registerExpiringFile(`/app/cache/gdot-media-tmp/${attId}/report.pdf`, { attachmentId: attId });
    expect(r.manifest.snapshot().files.map((f) => f.path)).toContain(`/app/files/gdot-media/${attId}.genc`);
    expect(r.manifest.snapshot().files.map((f) => f.path)).toContain(`/app/cache/gdot-media-tmp/${attId}/report.pdf`);

    // User views the message -> markDisplayed re-seals under the short 60s bucket!
    await r.disappearing.markDisplayed([msgId], r.getNow());
    const rawAfterDisplay = await r.db.getFirst<{ plaintext: string }>("SELECT plaintext FROM messages WHERE id = ?", [msgId]);
    const shortBucket = extractSealedBucketId(rawAfterDisplay!.plaintext)!;
    expect(shortBucket).not.toBe(initialBucket);
    expect(Number(shortBucket)).toBeLessThanOrEqual(r.getNow() + 120_000);

    // Message and group preview remain readable before 60s elapse.
    expect((await r.messages.getById(msgId))?.plaintext).toBe("group-incoming-secret");
    expect((await r.groups.getGroup(groupId))?.lastMessagePreview).toBe("group-incoming-secret");

    // Advance past 60s and run sweepBeforeLock().
    r.advance(65_000);
    await r.disappearing.sweepBeforeLock();
    expect(await r.messages.getById(msgId)).toBeNull();
    expect(r.manifest.snapshot().files.map((f) => f.path)).not.toContain(`/app/files/gdot-media/${attId}.genc`);
  });
});
