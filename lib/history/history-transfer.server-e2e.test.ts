/**
 * Phase 3 round 1b — full chat-history transfer to a newly linked device, over the real API +
 * Postgres (server E2E). The old phone has 1:1 and group history (texts both ways, a reaction,
 * read state, a disappearing timer, incoming media it downloaded) BEFORE the tablet is linked;
 * the tablet shows a one-time QR, the phone scans it, confirms with the app PIN and the history
 * moves as encrypted segments through the relay. Also: previews-only mode, a wrong PIN, a
 * pending (not yet active) device, the relay's access rules for history segments and a cancel.
 * Every test registers its own fresh accounts, chats and groups.
 * Run with: npm run test:server-e2e
 */
import { describe, expect, it } from "vitest";

import { ApiError } from "@/lib/api/api-client";
import { ensureConversation } from "@/lib/auth/start-conversation";
import type { LocalMessage } from "@/lib/db/types";
import type { MediaMode } from "@/lib/history/history-protocol";
import { decryptFixedSlotCipherToPlaintext } from "@/lib/media/media-at-rest";
import { createClientStack, pumpAll, type ClientStack } from "@/lib/test/server-e2e/client-stack";
import { cleanRecording } from "@/lib/test/media-fixtures";

const T = 300_000;
const unique = (who: string) => who + "-" + crypto.randomUUID().slice(0, 8);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * The drive loop polls the relay as fast as it can, and on a fast machine one device can exceed
 * the server's global per-device safety-net limit (2,000 requests / 60 s), which answers 429.
 * The limit is left as in production; instead, when the server says 429, wait exactly as long as
 * its Retry-After header asks (plus a small margin) and try again. Anything else is rethrown.
 */
async function withRateLimitBackoff<T>(fn: () => Promise<T>, maxRetries = 3): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      if (!(e instanceof ApiError) || e.status !== 429 || attempt >= maxRetries) throw e;
      await sleep((e.retryAfterMs ?? 1000 * 2 ** attempt) + 250);
    }
  }
}

const chatWith = (from: ClientStack, to: ClientStack) =>
  ensureConversation({ conversationStore: from.conversationStore, peerUserId: to.userId, peerUsername: to.username, peerDeviceId: to.deviceId });

const content = (s: ClientStack, conversationId: string): LocalMessage[] =>
  [...s.messageStore.messages.values()].filter((m) => m.conversationId === conversationId && m.kind !== "system").sort((a, b) => a.createdAt - b.createdAt || a.clientId.localeCompare(b.clientId));

async function group(creator: ClientStack, members: ClientStack[]) {
  const g = await creator.groupsApi.create({ memberUserIds: members.map((m) => m.userId) });
  await creator.groupSyncService.syncGroup(g.id, g);
  for (const m of members) await m.syncService.syncGroups();
  await withRateLimitBackoff(() => pumpAll([creator, ...members]));
  return g.id;
}

async function voice(s: ClientStack, conversationId: string, groupId?: string) {
  const uri = "mem://voice-" + crypto.randomUUID();
  const bytes = cleanRecording({ totalSize: 9_000 + Math.floor(Math.random() * 5_000), seed: 1 + Math.floor(Math.random() * 1000) });
  s.mediaFiles.set(uri, bytes);
  await s.syncService.sendOutgoingMedia(conversationId, { uri, kind: "voice", mimeType: "audio/m4a", durationMs: 1500, ...(groupId ? { groupId } : {}) });
  return bytes;
}

async function downloadAll(s: ClientStack, conversationId: string) {
  for (const m of content(s, conversationId).filter((x) => x.attachmentId)) {
    for (let i = 0; i < 100; i++) {
      const row = await s.stores.attachmentStore.get(m.attachmentId!);
      if (row?.transferState === "available") break;
      if (i % 20 === 0) await s.mediaTransfer!.downloadAttachment(m.attachmentId!).catch(() => undefined);
      await sleep(50);
    }
    expect((await s.stores.attachmentStore.get(m.attachmentId!))?.transferState).toBe("available");
  }
}

/**
 * Pull the relay until nothing moves. Only the receiving side's queue is awaited: the sending
 * side's upload loop waits for acks that only arrive through the next pull.
 */
async function drive(oldPhone: ClientStack, newPhone: ClientStack, others: ClientStack[] = [], until?: () => boolean) {
  const terminal = ["done", "failed", "cancelled"];
  for (let i = 0; i < 300; i++) {
    await withRateLimitBackoff(() => pumpAll([oldPhone, newPhone, ...others]));
    await newPhone.historyTransfer.whenIdle();
    const a = oldPhone.historyTransfer.ui.getState().phase;
    const b = newPhone.historyTransfer.ui.getState().phase;
    if (until ? until() : terminal.includes(a) && terminal.includes(b)) break;
    await sleep(50);
  }
  if (!until) await oldPhone.historyTransfer.whenIdle();
}

async function transfer(oldPhone: ClientStack, newPhone: ClientStack, mediaMode: MediaMode) {
  const qr = await newPhone.historyTransfer.startReceive();
  expect(newPhone.historyTransfer.ui.getState().phase).toBe("showing_qr");
  expect(await oldPhone.historyTransfer.inspectQr(qr)).toEqual({ transferId: expect.any(String), deviceId: newPhone.deviceId });
  await oldPhone.historyTransfer.approveSend({ pin: oldPhone.historyPin.value, mediaMode });
  await drive(oldPhone, newPhone);
}

/** The old phone's history: 1:1 with Bob, a group with Bob and Carol, both with media from Bob. */
async function history() {
  const phone = await createClientStack(unique("h-phone"), { media: true });
  const bob = await createClientStack(unique("h-bob"), { media: true });
  const carol = await createClientStack(unique("h-carol"), { media: true });
  const dmPhone = await chatWith(phone, bob);
  const dmBob = await chatWith(bob, phone);
  const gid = await group(phone, [bob, carol]);
  const all = [phone, bob, carol];

  await phone.disappearing.setConversationTimer(dmPhone.id, 3600);
  await withRateLimitBackoff(() => pumpAll(all));
  for (let i = 0; i < 6; i++) {
    await phone.syncService.sendOutgoing(dmPhone.id, "to bob " + i + " " + crypto.randomUUID());
    await bob.syncService.sendOutgoing(dmBob.id, "from bob " + i + " " + crypto.randomUUID());
    await phone.syncService.sendGroupOutgoing(gid, "to group " + i + " " + crypto.randomUUID());
    await carol.syncService.sendGroupOutgoing(gid, "from carol " + i + " " + crypto.randomUUID());
  }
  const dmVoice = await voice(bob, dmBob.id);
  const groupVoice = await voice(bob, gid, gid);
  await withRateLimitBackoff(() => pumpAll(all));
  await downloadAll(phone, dmPhone.id);
  await downloadAll(phone, gid);

  const firstFromBob = content(phone, dmPhone.id).find((m) => m.direction === "incoming" && m.kind === "text")!;
  await phone.syncService.sendReaction({ conversationId: dmPhone.id, targetServerEnvelopeId: firstFromBob.serverEnvelopeId!, targetClientMessageId: firstFromBob.clientId, emoji: "🔥", op: "add" });
  await phone.stores.reactionStore.apply(firstFromBob.id, "🔥", phone.userId, "add"); // what the chat screen does on tap
  await phone.syncService.markMessagesRead(dmPhone.id, content(phone, dmPhone.id).filter((m) => m.direction === "incoming"));
  await withRateLimitBackoff(() => pumpAll(all));
  expect(await phone.stores.reactionStore.listForMessage(firstFromBob.id)).toEqual([{ emoji: "🔥", users: [phone.userId], count: 1 }]);
  return { phone, bob, carol, dmPhone, gid, dmVoice, groupVoice, firstFromBob };
}

async function expectSameMedia(newPhone: ClientStack, m: LocalMessage, plain: Uint8Array) {
  const row = (await newPhone.stores.attachmentStore.get(m.attachmentId!))!;
  expect(row).toMatchObject({ transferState: "available", atRestEncrypted: true });
  const bytes = newPhone.mediaDownloads.get(m.attachmentId!)!.bytes();
  const out = decryptFixedSlotCipherToPlaintext({
    key: row.mediaKey,
    noncePrefix: row.noncePrefix,
    attachmentId: row.attachmentId,
    plainSize: row.plainSizeBytes,
    chunkSize: row.chunkSize,
    chunkCount: row.chunkCount,
    fileBytes: bytes,
  });
  expect([...out]).toEqual([...plain]);
}

describe("server-e2e: chat history to a newly linked device (round 1b)", () => {
  it(
    "1:1 and group history (texts, reaction, read state, timer, downloaded media) all arrive on the new tablet; relay copies are gone",
    async () => {
      const h = await history();
      const tablet = await createClientStack(unique("h-tab"), { linkFrom: h.phone, media: true });
      await withRateLimitBackoff(() => pumpAll([h.phone, tablet, h.bob, h.carol]));
      const dmTabletBefore = await tablet.conversationStore.getByPeer(h.bob.userId);
      expect(dmTabletBefore ? content(tablet, dmTabletBefore.id) : []).toHaveLength(0);

      await transfer(h.phone, tablet, "all");
      expect(h.phone.historyTransfer.ui.getState()).toMatchObject({ phase: "done", role: "source" });
      expect(tablet.historyTransfer.ui.getState()).toMatchObject({ phase: "done", role: "target" });

      // Same chats, same messages (by their account-wide id), same direction — 1:1 and group alike.
      const dmTablet = (await tablet.conversationStore.getByPeer(h.bob.userId))!;
      expect(dmTablet).toBeTruthy();
      for (const [src, dst] of [
        [h.dmPhone.id, dmTablet.id],
        [h.gid, h.gid],
      ] as const) {
        const want = content(h.phone, src).map((m) => [m.clientId, m.direction, m.kind, m.kind === "text" ? m.plaintext : ""]);
        const got = content(tablet, dst).map((m) => [m.clientId, m.direction, m.kind, m.kind === "text" ? m.plaintext : ""]);
        expect(want.length).toBeGreaterThanOrEqual(13);
        expect(got.sort()).toEqual(want.sort());
      }
      expect(await tablet.groupStore.getGroup(h.gid)).toBeTruthy();

      // Media: the tablet has the files and they decrypt to what Bob recorded.
      const dmVoiceMsg = content(tablet, dmTablet.id).find((m) => m.kind === "voice")!;
      const groupVoiceMsg = content(tablet, h.gid).find((m) => m.kind === "voice")!;
      await expectSameMedia(tablet, dmVoiceMsg, h.dmVoice);
      await expectSameMedia(tablet, groupVoiceMsg, h.groupVoice);

      // Reaction, read state and the disappearing timer came along.
      const reacted = content(tablet, dmTablet.id).find((m) => m.clientId === h.firstFromBob.clientId)!;
      expect(await tablet.stores.reactionStore.listForMessage(reacted.id)).toEqual([{ emoji: "🔥", users: [h.phone.userId], count: 1 }]);
      expect((await tablet.conversationStore.getById(dmTablet.id))?.unreadCount).toBe(0);
      expect((await tablet.disappearingStore.getTimer(dmTablet.id))?.ttlSec).toBe(3600);

      // Nothing left behind: no transfer rows, and the contacts never saw any of it.
      expect(await h.phone.historyStore.list()).toEqual([]);
      expect(await tablet.historyStore.list()).toEqual([]);
      for (const s of [h.bob, h.carol]) {
        expect([...s.messageStore.messages.values()].some((m) => m.plaintext.includes("gdot.own.hist_"))).toBe(false);
      }

      // Running it again does not duplicate anything (import is by message id).
      const before = tablet.messageStore.messages.size;
      await transfer(h.phone, tablet, "all");
      expect(tablet.historyTransfer.ui.getState().phase).toBe("done");
      expect(tablet.messageStore.messages.size).toBe(before);
    },
    T,
  );

  it(
    "previews-only: messages arrive, media stays to be downloaded later (no file copied)",
    async () => {
      const h = await history();
      const tablet = await createClientStack(unique("h-tab2"), { linkFrom: h.phone, media: true });
      await transfer(h.phone, tablet, "previews");
      expect(tablet.historyTransfer.ui.getState().phase).toBe("done");
      const dmTablet = (await tablet.conversationStore.getByPeer(h.bob.userId))!;
      expect(content(tablet, dmTablet.id).length).toBe(content(h.phone, h.dmPhone.id).length);
      for (const m of [...content(tablet, dmTablet.id), ...content(tablet, h.gid)].filter((x) => x.attachmentId)) {
        expect((await tablet.stores.attachmentStore.get(m.attachmentId!))?.transferState).not.toBe("available");
        expect(tablet.mediaDownloads.has(m.attachmentId!)).toBe(false);
      }
    },
    T,
  );

  it(
    "a wrong PIN sends nothing; the same QR still works with the right PIN",
    async () => {
      const phone = await createClientStack(unique("h-pin"));
      const bob = await createClientStack(unique("h-pin-bob"));
      const dm = await chatWith(phone, bob);
      await phone.syncService.sendOutgoing(dm.id, "hello " + crypto.randomUUID());
      await withRateLimitBackoff(() => pumpAll([phone, bob]));
      const tablet = await createClientStack(unique("h-pin-tab"), { linkFrom: phone });
      const qr = await tablet.historyTransfer.startReceive();
      await phone.historyTransfer.inspectQr(qr);
      await expect(phone.historyTransfer.approveSend({ pin: phone.historyPin.value + "9", mediaMode: "all" })).rejects.toThrow();
      expect(await phone.historyStore.list()).toEqual([]);
      await drive(phone, tablet, [], () => true);
      expect(tablet.historyTransfer.ui.getState().phase).toBe("showing_qr");
      await phone.historyTransfer.approveSend({ pin: phone.historyPin.value, mediaMode: "all" });
      await drive(phone, tablet);
      const got = (await tablet.conversationStore.getByPeer(bob.userId))!;
      expect(content(tablet, got.id).map((m) => m.clientId)).toEqual(content(phone, dm.id).map((m) => m.clientId));
    },
    T,
  );

  it(
    "a pending (not yet active) device can neither show a transfer QR nor be offered history; the relay refuses it too",
    async () => {
      const phone = await createClientStack(unique("h-pend"));
      const pending = await createClientStack(unique("h-pend-new"), { qrLinkFrom: { from: phone, mode: "pending" } });
      await expect(pending.historyTransfer.startReceive()).rejects.toMatchObject({ code: "NOT_ACTIVE" });
      // A QR built by hand for the pending device is refused by the old phone.
      const fake = "gdot-hist:v1:" + crypto.randomUUID() + ":" + pending.deviceId + ":" + "A".repeat(43) + ":" + "A".repeat(43);
      await expect(phone.historyTransfer.inspectQr(fake)).rejects.toMatchObject({ code: "NOT_ACTIVE" });
      await expect(phone.historyBlobsApi.create({ recipientDeviceId: pending.deviceId, sizeBytes: 100 })).rejects.toMatchObject({ status: 403 });
    },
    T,
  );

  it(
    "relay rules for history segments: same account and the named device only; deleted after the download",
    async () => {
      const phone = await createClientStack(unique("h-rel"));
      const tablet = await createClientStack(unique("h-rel-tab"), { linkFrom: phone });
      const eve = await createClientStack(unique("h-rel-eve"));
      await expect(eve.historyBlobsApi.create({ recipientDeviceId: tablet.deviceId, sizeBytes: 100 })).rejects.toMatchObject({ status: 403 });
      await expect(phone.historyBlobsApi.create({ recipientDeviceId: phone.deviceId, sizeBytes: 100 })).rejects.toMatchObject({ status: 400 });
      const bytes = crypto.getRandomValues(new Uint8Array(1000));
      const b = await phone.historyBlobsApi.create({ recipientDeviceId: tablet.deviceId, sizeBytes: bytes.length });
      expect(b.chunkCount).toBe(1);
      await expect(tablet.historyBlobsApi.putChunk(b.blobId, 0, bytes)).rejects.toMatchObject({ status: 403 });
      await phone.historyBlobsApi.putChunk(b.blobId, 0, bytes);
      await phone.historyBlobsApi.complete(b.blobId);
      await expect(eve.historyBlobsApi.getChunk(b.blobId, 0)).rejects.toMatchObject({ status: 403 });
      await expect(phone.historyBlobsApi.getChunk(b.blobId, 0)).rejects.toMatchObject({ status: 403 });
      expect([...(await tablet.historyBlobsApi.getChunk(b.blobId, 0))]).toEqual([...bytes]);
      await tablet.historyBlobsApi.downloadComplete(b.blobId);
      await expect(tablet.historyBlobsApi.getChunk(b.blobId, 0)).rejects.toMatchObject({ status: 404 });
    },
    T,
  );

  it(
    "cancelling on the new tablet mid-way rolls it back and stops the old phone; its relay copies are deleted",
    async () => {
      const phone = await createClientStack(unique("h-can"));
      const bob = await createClientStack(unique("h-can-bob"));
      const dm = await chatWith(phone, bob);
      await phone.syncService.sendOutgoing(dm.id, "first " + crypto.randomUUID());
      await withRateLimitBackoff(() => pumpAll([phone, bob]));
      // A long local history (stored directly: only the old phone's database matters here).
      for (let i = 0; i < 300; i++) {
        await phone.messageStore.insert({ id: crypto.randomUUID(), clientId: crypto.randomUUID(), conversationId: dm.id, direction: i % 2 ? "incoming" : "outgoing", kind: "text", plaintext: "m" + i + " " + "x".repeat(400), status: "delivered", senderDeviceId: i % 2 ? bob.deviceId : phone.deviceId, senderUserId: i % 2 ? bob.userId : phone.userId, createdAt: 1_000_000 + i });
      }
      const tablet = await createClientStack(unique("h-can-tab"), { linkFrom: phone });
      const qr = await tablet.historyTransfer.startReceive();
      await phone.historyTransfer.inspectQr(qr);
      await phone.historyTransfer.approveSend({ pin: phone.historyPin.value, mediaMode: "all" });
      // Let the key exchange finish and the first segments go up, then stop on the tablet.
      await drive(phone, tablet, [], () => tablet.historyTransfer.ui.getState().segments >= 1);
      expect(phone.historyTransfer.ui.getState().phase).toBe("sending");
      const sent = (await phone.historyStore.list()).flatMap((r) => r.pending.map((p) => p.blobId));
      await tablet.historyTransfer.cancel();
      await drive(phone, tablet);
      expect(tablet.historyTransfer.ui.getState().phase).toBe("cancelled");
      expect(phone.historyTransfer.ui.getState().phase).toBe("cancelled");
      const got = await tablet.conversationStore.getByPeer(bob.userId);
      expect(got ? content(tablet, got.id) : []).toHaveLength(0);
      expect(await phone.historyStore.list()).toEqual([]);
      expect(await tablet.historyStore.list()).toEqual([]);
      for (const id of sent) await expect(tablet.historyBlobsApi.getChunk(id, 0)).rejects.toMatchObject({ status: 404 });
    },
    T,
  );
});
