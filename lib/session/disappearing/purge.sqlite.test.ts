/**
 * Phase 2 round 6: a disappearing message is removed COMPLETELY from the real schema (all
 * migrations, real SQL stores over the sqlite3 CLI): message row, reactions, attachment row and
 * files, outbox, retry queue, media blob cache, group receipts; the chat preview is refreshed and
 * a tombstone is kept. Each table is queried afterwards. 1:1 and group, text and media.
 * Crash in the middle of a purge → the next sweep finishes it. Fresh database and ids per test.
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
import { OutboxStore } from "@/lib/db/outbox-store";
import { PendingOutgoingSendStore } from "@/lib/db/pending-outgoing-send-store";
import { ReactionStore } from "@/lib/db/reaction-store";
import type { LocalAttachment, LocalMessage } from "@/lib/db/types";
import { MediaBlobCacheStore } from "@/lib/media/media-blob-cache";
import { SqliteCliDatabase } from "@/lib/test/sqlite-cli-database";
import { bytesToBase64 } from "@/lib/crypto/encoding";
import {
  MemoryEnvelopeAttemptStore,
  MemorySessionResetCooldownStore,
} from "@/lib/db/envelope-attempt-store";
import { MemoryEnvelopeQuarantineStore } from "@/lib/db/envelope-quarantine-store";
import { InboundEnvelopeProcessor } from "@/lib/session/inbound/inbound-envelope-processor";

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
  const s = {
    db,
    messages: new MessageStore(db),
    reactions: new ReactionStore(db),
    attachments: new AttachmentStore(db),
    conversations: new ConversationStore(db),
    groups: new GroupStore(db),
    outbox: new OutboxStore(db),
    pending: new PendingOutgoingSendStore(db),
    blobs: new MediaBlobCacheStore(db),
    receipts: new GroupReceiptStore(db),
    store: new SqlDisappearingStore(db),
  };
  const deletedFiles: string[] = [];
  const me = { userId: randomUUID(), deviceId: randomUUID() };
  const svc = new DisappearingService({
    store: s.store,
    messageStore: s.messages,
    reactionStore: s.reactions,
    attachmentStore: s.attachments,
    conversationStore: s.conversations,
    groupStore: s.groups,
    outboxStore: s.outbox,
    mediaBlobCache: s.blobs,
    pendingSends: s.pending,
    groupReceiptStore: s.receipts,
    deleteAttachmentFiles: async (row) => void deletedFiles.push(row.localUri ?? "", row.attachmentId),
    checkpoint: async () => void (await db.getFirst("PRAGMA wal_checkpoint(TRUNCATE)")),
    localIdentity: async () => me,
    now: () => now,
    setTimer: () => null,
    clearTimer: () => undefined,
  });
  return { ...s, svc, deletedFiles, me, advance: (ms: number) => void (now += ms), now: () => now };
}

type Rig = Awaited<ReturnType<typeof rig>>;

async function chat(r: Rig, isGroup: boolean) {
  const id = randomUUID();
  if (isGroup) {
    await r.groups.upsertGroup({
      id,
      encryptedMetadata: null,
      createdByUserId: r.me.userId,
      createdAt: r.now(),
      myRole: "admin",
      lastMessagePreview: "",
      lastMessageAt: 0,
      unreadCount: 0,
    });
  } else {
    await r.conversations.upsert({
      id,
      peerUserId: randomUUID(),
      peerUsername: "peer",
      peerDeviceId: randomUUID(),
      lastMessagePreview: "",
      lastMessageAt: 0,
      unreadCount: 0,
    });
  }
  return id;
}

/** One message with every kind of related row. */
async function fullMessage(r: Rig, conversationId: string, isGroup: boolean, kind: "text" | "voice", text: string, createdAt: number) {
  const m: LocalMessage = {
    id: randomUUID(),
    clientId: randomUUID(),
    conversationId,
    direction: "outgoing",
    kind,
    plaintext: kind === "text" ? text : "",
    status: "sent",
    senderDeviceId: r.me.deviceId,
    senderUserId: r.me.userId,
    serverEnvelopeId: randomUUID(),
    createdAt,
  };
  let attachment: LocalAttachment | null = null;
  if (kind === "voice") {
    attachment = {
      attachmentId: randomUUID(),
      messageId: m.id,
      kind: "voice",
      mimeType: "audio/m4a",
      plainSizeBytes: 10,
      chunkSize: 10,
      chunkCount: 1,
      mediaKey: new Uint8Array(32).fill(7),
      noncePrefix: new Uint8Array(8).fill(3),
      localUri: `file:///gdot-media/${randomUUID()}.genc`,
      transferState: "available",
      uploadedChunks: [0],
      downloadedChunks: [],
      createdAt,
      updatedAt: createdAt,
      ...(isGroup ? { groupId: conversationId } : {}),
    };
    m.attachmentId = attachment.attachmentId;
  }
  await r.messages.insert(m);
  if (attachment) await r.attachments.upsert(attachment);
  await r.reactions.apply(m.id, "👍", randomUUID(), "add");
  await r.outbox.upsertPending({
    clientMessageId: m.clientId,
    localMessageId: m.id,
    conversationId,
    peerUserId: isGroup ? "group" : "peer",
    peerDeviceId: isGroup ? "group" : "dev",
    plaintext: text,
    payloadKind: kind === "voice" ? "media" : "text",
    ...(isGroup ? { groupId: conversationId } : {}),
    createdAt,
    expiresAt: createdAt + 86_400_000,
  });
  await r.pending.enqueue({ clientMessageId: m.clientId, localMessageId: m.id, conversationId, plaintext: text, createdAt, nextAttemptAt: createdAt });
  await r.blobs.put(m.clientId, new Uint8Array([1, 2, 3]), createdAt);
  if (isGroup) {
    await r.receipts.upsert({ groupId: conversationId, clientMessageId: m.clientId, fromUserId: randomUUID(), fromDeviceId: randomUUID(), kind: "read", at: createdAt });
  }
  return { m, attachment };
}

async function count(r: Rig, sql: string, params: (string | number)[]) {
  const row = await r.db.getFirst<{ n: number }>(sql, params);
  return row?.n ?? 0;
}

async function relatedRows(r: Rig, m: LocalMessage, attachmentId?: string) {
  return {
    messages: await count(r, `SELECT COUNT(*) AS n FROM messages WHERE id = ?`, [m.id]),
    reactions: await count(r, `SELECT COUNT(*) AS n FROM message_reactions WHERE message_id = ?`, [m.id]),
    attachments: await count(r, `SELECT COUNT(*) AS n FROM local_attachments WHERE message_id = ? OR attachment_id = ?`, [m.id, attachmentId ?? "-"]),
    outbox: await count(r, `SELECT COUNT(*) AS n FROM message_outbox WHERE client_message_id = ? OR local_message_id = ?`, [m.clientId, m.id]),
    pending: await count(r, `SELECT COUNT(*) AS n FROM pending_outgoing_sends WHERE client_message_id = ?`, [m.clientId]),
    blobs: await count(r, `SELECT COUNT(*) AS n FROM media_blob_cache WHERE client_message_id = ?`, [m.clientId]),
    receipts: await count(r, `SELECT COUNT(*) AS n FROM group_receipts WHERE client_message_id = ?`, [m.clientId]),
    expiry: await count(r, `SELECT COUNT(*) AS n FROM message_expiry WHERE message_id = ?`, [m.id]),
  };
}

const NONE = { messages: 0, reactions: 0, attachments: 0, outbox: 0, pending: 0, blobs: 0, receipts: 0, expiry: 0 };

describe.skipIf(!hasSqlite).each([
  { name: "1:1", isGroup: false },
  { name: "group", isGroup: true },
])("disappearing purge on the real schema ($name)", ({ isGroup }) => {
  it("text and voice: every related row and file is gone, the preview is refreshed, tombstones are kept", async () => {
    const r = await rig();
    const id = await chat(r, isGroup);
    const keepText = `keep-${randomUUID()}`;
    const kept = await fullMessage(r, id, isGroup, "text", keepText, r.now() - 10_000);
    const text = await fullMessage(r, id, isGroup, "text", `gone-${randomUUID()}`, r.now());
    const voice = await fullMessage(r, id, isGroup, "voice", "", r.now() + 1);
    await r.svc.trackOutgoing({ id: text.m.id, conversationId: id, isGroup }, 300, r.now());
    await r.svc.trackOutgoing({ id: voice.m.id, conversationId: id, isGroup }, 300, r.now());
    if (isGroup) await r.groups.touchPreview(id, "voice preview", r.now() + 1);
    else {
      const c = (await r.conversations.getById(id))!;
      await r.conversations.upsert({ ...c, lastMessagePreview: "Voice message", lastMessageAt: r.now() + 1 });
    }

    r.advance(299_000);
    expect(await r.svc.sweep()).toBe(0);
    expect((await relatedRows(r, text.m)).messages).toBe(1);

    r.advance(1_000);
    expect(await r.svc.sweep()).toBe(2);
    expect(await relatedRows(r, text.m)).toEqual(NONE);
    expect(await relatedRows(r, voice.m, voice.attachment!.attachmentId)).toEqual(NONE);
    expect(r.deletedFiles).toContain(voice.attachment!.localUri);
    // Untouched: the message without a timer keeps everything.
    const k = await relatedRows(r, kept.m);
    expect(k.messages).toBe(1);
    expect(k.reactions).toBe(1);
    expect(k.outbox).toBe(1);
    // Preview now shows the remaining message.
    const preview = isGroup ? (await r.groups.getGroup(id))!.lastMessagePreview : (await r.conversations.getById(id))!.lastMessagePreview;
    expect(preview).toBe(keepText);
    // Tombstones by envelope id and client id.
    expect(await r.svc.isGone({ serverEnvelopeId: text.m.serverEnvelopeId })).toBe(true);
    expect(await r.svc.isGone({ clientId: voice.m.clientId })).toBe(true);
    expect(await r.svc.isGone({ serverEnvelopeId: kept.m.serverEnvelopeId, clientId: kept.m.clientId })).toBe(false);
    // Tombstones end after the server TTL window.
    r.advance(9 * 86_400_000);
    await r.svc.sweep();
    expect(await count(r, `SELECT COUNT(*) AS n FROM disappeared_tombstones`, [])).toBe(0);
  });

  it("a crash in the middle of a purge is finished by the next sweep (idempotent)", async () => {
    const r = await rig();
    const id = await chat(r, isGroup);
    const v = await fullMessage(r, id, isGroup, "voice", "", r.now());
    await r.svc.trackOutgoing({ id: v.m.id, conversationId: id, isGroup }, 300, r.now());
    r.advance(300_000);
    const spy = vi.spyOn(r.reactions, "deleteForMessage").mockRejectedValueOnce(new Error("crash"));
    await expect(r.svc.sweep()).rejects.toThrow("crash");
    // Partly done (attachment gone, message still there) and still due.
    const mid = await relatedRows(r, v.m, v.attachment!.attachmentId);
    expect(mid.attachments).toBe(0);
    expect(mid.messages).toBe(1);
    expect(mid.expiry).toBe(1);
    spy.mockRestore();
    expect(await r.svc.sweep()).toBe(1);
    expect(await relatedRows(r, v.m, v.attachment!.attachmentId)).toEqual(NONE);
    expect(await r.svc.sweep()).toBe(0);
  });

  it("incoming: the clock starts when displayed; never displayed → gone after the 4-week cap", async () => {
    const r = await rig();
    const id = await chat(r, isGroup);
    const mk = async () => {
      const m: LocalMessage = {
        id: randomUUID(),
        clientId: randomUUID(),
        conversationId: id,
        direction: "incoming",
        kind: "text",
        plaintext: `in-${randomUUID()}`,
        status: "delivered",
        senderDeviceId: randomUUID(),
        senderUserId: randomUUID(),
        serverEnvelopeId: randomUUID(),
        createdAt: r.now(),
      };
      await r.messages.insert(m);
      await r.svc.trackIncoming({ id: m.id, conversationId: id, isGroup }, 3600, r.now());
      return m;
    };
    const read = await mk();
    const unread = await mk();
    r.advance(2 * 3600_000);
    expect(await r.svc.sweep()).toBe(0); // nothing displayed yet → nothing due
    expect(await r.svc.markDisplayed([read.id])).toBe(1);
    expect(await r.svc.markDisplayed([read.id])).toBe(0); // only the first display counts
    r.advance(3600_000 - 1);
    expect(await r.svc.sweep()).toBe(0);
    r.advance(1);
    expect(await r.svc.sweep()).toBe(1);
    expect((await relatedRows(r, read)).messages).toBe(0);
    expect((await relatedRows(r, unread)).messages).toBe(1);
    r.advance(28 * 86_400_000);
    expect(await r.svc.sweep()).toBe(1);
    expect((await relatedRows(r, unread)).messages).toBe(0);
  });

  it("Phase 3 round 1: read on another own device → the clock starts at the real read time, never in the future", async () => {
    const r = await rig();
    const id = await chat(r, isGroup);
    const mk = async () => {
      const m: LocalMessage = {
        id: randomUUID(),
        clientId: randomUUID(),
        conversationId: id,
        direction: "incoming",
        kind: "text",
        plaintext: `in-${randomUUID()}`,
        status: "delivered",
        senderDeviceId: randomUUID(),
        senderUserId: randomUUID(),
        serverEnvelopeId: randomUUID(),
        createdAt: r.now(),
      };
      await r.messages.insert(m);
      await r.svc.trackIncoming({ id: m.id, conversationId: id, isGroup }, 3600, r.now());
      return m;
    };
    const past = await mk();
    const future = await mk();
    const readElsewhereAt = r.now() + 600_000; // read on the other phone 10 min after arrival
    r.advance(1_800_000); // the notice reaches this phone 30 min after arrival
    expect(await r.svc.markDisplayed([past.id], readElsewhereAt)).toBe(1);
    expect(await r.svc.markDisplayed([future.id], r.now() + 86_400_000)).toBe(1); // clamped to now
    r.advance(3600_000 - 1_800_000 + 600_000 - 1); // 1 ms before read + 1 h
    expect(await r.svc.sweep()).toBe(0);
    r.advance(1);
    expect(await r.svc.sweep()).toBe(1);
    expect((await relatedRows(r, past)).messages).toBe(0);
    expect((await relatedRows(r, future)).messages).toBe(1);
    r.advance(1_800_000 - 600_000);
    expect(await r.svc.sweep()).toBe(1);
    expect((await relatedRows(r, future)).messages).toBe(0);
  });

  it("P2-01: earlier synced read shortens an already-displayed expiry; later read never extends it", async () => {
    const r = await rig();
    const id = await chat(r, isGroup);
    const createdAt = r.now();
    const m: LocalMessage = {
      id: randomUUID(),
      clientId: randomUUID(),
      conversationId: id,
      direction: "incoming",
      kind: "text",
      plaintext: "in-" + randomUUID(),
      status: "delivered",
      senderDeviceId: randomUUID(),
      senderUserId: randomUUID(),
      serverEnvelopeId: randomUUID(),
      createdAt,
    };
    await r.messages.insert(m);
    await r.svc.trackIncoming({ id: m.id, conversationId: id, isGroup }, 3600, createdAt);

    // Displayed locally 20 min after arrival.
    r.advance(1_200_000);
    expect(await r.svc.markDisplayed([m.id])).toBe(1);
    // A later timestamp never extends the clock.
    expect(await r.svc.markDisplayed([m.id], createdAt + 1_500_000)).toBe(0);
    // An earlier synced read (5 min after arrival) pulls the expiry earlier.
    expect(await r.svc.markDisplayed([m.id], createdAt + 300_000)).toBe(1);
    const entry = await r.store.get(m.id);
    expect(entry?.displayedAtMs).toBe(createdAt + 300_000);
    expect(entry?.expiresAtMs).toBe(createdAt + 300_000 + 3_600_000);

    // Advance to 1 ms before shortened expiry → still present; +1 ms → gone.
    r.advance(300_000 + 3_600_000 - 1_200_000 - 1);
    expect(await r.svc.sweep()).toBe(0);
    r.advance(1);
    expect(await r.svc.sweep()).toBe(1);
    expect((await relatedRows(r, m)).messages).toBe(0);
  });

  it("P2-01: synced read whose expiry is already past purges and tombstones immediately without waiting for sweep()", async () => {
    const r = await rig();
    const id = await chat(r, isGroup);
    const createdAt = r.now();
    const m: LocalMessage = {
      id: randomUUID(),
      clientId: randomUUID(),
      conversationId: id,
      direction: "incoming",
      kind: "text",
      plaintext: "in-" + randomUUID(),
      status: "delivered",
      senderDeviceId: randomUUID(),
      senderUserId: randomUUID(),
      serverEnvelopeId: randomUUID(),
      createdAt,
    };
    await r.messages.insert(m);
    await r.svc.trackIncoming({ id: m.id, conversationId: id, isGroup }, 300, createdAt);

    // Device was offline for 10 min; other device read it 10 s after arrival (expired 5 min ago).
    r.advance(600_000);
    expect(await r.svc.markDisplayed([m.id], createdAt + 10_000)).toBe(1);
    // Already purged and tombstoned immediately inside markDisplayed.
    expect(await relatedRows(r, m)).toEqual(NONE);
    expect(await r.svc.isGone({ serverEnvelopeId: m.serverEnvelopeId, clientId: m.clientId })).toBe(true);
  });
});

describe.skipIf(!hasSqlite)("P2-03: group clientMessageId tombstone re-delivery", () => {
  it("drops a re-delivered expired group message arriving under a new serverEnvelopeId via its cid tombstone", async () => {
    const r = await rig();
    const groupId = await chat(r, true);
    const senderUserId = randomUUID();
    const senderDeviceId = randomUUID();
    const clientId = randomUUID();
    const envId1 = "env-group-1-" + randomUUID();
    const envId2 = "env-group-2-" + randomUUID();
    const acked: string[] = [];

    const groupPlaintext = JSON.stringify({
      v: 1,
      t: "text",
      text: "ephemeral group secret",
      clientMessageId: clientId,
      exp: { ttlSec: 60 },
    });

    const processor = new InboundEnvelopeProcessor({
      messagesApi: {
        ack: async (id: string) => {
          acked.push(id);
        },
      } as never,
      signalService: {
        decryptIncoming: async () => {
          throw new Error("not used for group");
        },
        getIdentityTrust: async () => ({ keyChanged: false, verified: false, hasRemote: true }),
      } as never,
      messageStore: r.messages,
      conversationStore: r.conversations,
      reactionStore: r.reactions,
      quarantineStore: new MemoryEnvelopeQuarantineStore(),
      attemptStore: new MemoryEnvelopeAttemptStore(),
      sessionResetApi: { request: async () => undefined } as never,
      sessionResetCooldown: new MemorySessionResetCooldownStore(),
      mediaTransfer: null,
      disappearing: r.svc,
      groupStore: r.groups,
      decryptGroupCiphertext: async () => ({ text: groupPlaintext }),
      isDbReady: () => true,
      clock: () => r.now(),
    });

    const makeGroupEnvelope = (id: string) => ({
      id,
      senderDeviceId,
      senderUserId,
      messageType: 4,
      ciphertextBase64: bytesToBase64(new Uint8Array([1, 2, 3])),
      createdAt: new Date(r.now()).toISOString(),
      groupId,
    });

    // 1. Initial group delivery with env-1 -> stored, tracked, and acked.
    await processor.processEnvelope(makeGroupEnvelope(envId1));
    expect(acked).toEqual([envId1]);
    const stored = await r.messages.getByClientId(clientId);
    expect(stored).not.toBeNull();
    expect(stored!.serverEnvelopeId).toBe(envId1);

    // 2. Displayed, expires after 60s, and purged -> cid:<clientId> tombstone recorded.
    expect(await r.svc.markDisplayed([stored!.id])).toBe(1);
    r.advance(60_000);
    expect(await r.svc.sweep()).toBe(1);
    expect(await relatedRows(r, stored!)).toEqual(NONE);
    expect(await r.svc.isGone({ serverEnvelopeId: envId2, clientId })).toBe(true);

    // 3. Re-delivery of the same group message under a DIFFERENT serverEnvelopeId (env-2).
    await processor.processEnvelope(makeGroupEnvelope(envId2));

    // Silently dropped (never re-inserted) and env-2 is acknowledged.
    expect(await r.messages.getByClientId(clientId)).toBeNull();
    expect(await r.messages.getByServerEnvelopeId(envId2)).toBeNull();
    expect(acked).toEqual([envId1, envId2]);
  });
});
