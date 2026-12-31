/**
 * Round 1b follow-up — media the old phone never downloaded, over the real API + Postgres.
 * Bob sends a voice note in the 1:1 chat and in the group; the old phone does NOT download them.
 * Before copying, the old phone fetches them from the relay with its own access and includes them;
 * if Bob deleted the server copy, the new tablet stores them as "unavailable" ("no longer
 * available"). Previews-only never downloads. Fresh accounts, chats and groups per test.
 * Run with: npm run test:server-e2e
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import { ensureConversation } from "@/lib/auth/start-conversation";
import type { LocalMessage } from "@/lib/db/types";
import type { MediaMode } from "@/lib/history/history-protocol";
import { decryptFixedSlotCipherToPlaintext } from "@/lib/media/media-at-rest";
import { createClientStack, pumpAll, type ClientStack } from "@/lib/test/server-e2e/client-stack";
import { cleanRecording } from "@/lib/test/media-fixtures";
import { useMediaStore } from "@/stores/media-store";

const T = 300_000;
const unique = (who: string) => who + "-" + crypto.randomUUID().slice(0, 8);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const chatWith = (from: ClientStack, to: ClientStack) =>
  ensureConversation({ conversationStore: from.conversationStore, peerUserId: to.userId, peerUsername: to.username, peerDeviceId: to.deviceId });
const content = (s: ClientStack, conversationId: string): LocalMessage[] =>
  [...s.messageStore.messages.values()].filter((m) => m.conversationId === conversationId && m.kind !== "system");

async function group(creator: ClientStack, members: ClientStack[]) {
  const g = await creator.groupsApi.create({ memberUserIds: members.map((m) => m.userId) });
  await creator.groupSyncService.syncGroup(g.id, g);
  for (const m of members) await m.syncService.syncGroups();
  await pumpAll([creator, ...members]);
  return g.id;
}

async function voice(s: ClientStack, conversationId: string, groupId?: string) {
  const uri = "mem://voice-" + crypto.randomUUID();
  const bytes = cleanRecording({ totalSize: 9_000 + Math.floor(Math.random() * 5_000), seed: 1 + Math.floor(Math.random() * 1000) });
  s.mediaFiles.set(uri, bytes);
  await s.syncService.sendOutgoingMedia(conversationId, { uri, kind: "voice", mimeType: "audio/m4a", durationMs: 1500, ...(groupId ? { groupId } : {}) });
  return bytes;
}

async function drive(oldPhone: ClientStack, newPhone: ClientStack) {
  const terminal = ["done", "failed", "cancelled"];
  for (let i = 0; i < 300; i++) {
    await pumpAll([oldPhone, newPhone]);
    await newPhone.historyTransfer.whenIdle();
    if (terminal.includes(oldPhone.historyTransfer.ui.getState().phase) && terminal.includes(newPhone.historyTransfer.ui.getState().phase)) break;
    await sleep(50);
  }
  await oldPhone.historyTransfer.whenIdle();
}

async function transfer(oldPhone: ClientStack, newPhone: ClientStack, mediaMode: MediaMode) {
  const qr = await newPhone.historyTransfer.startReceive();
  await oldPhone.historyTransfer.inspectQr(qr);
  await oldPhone.historyTransfer.approveSend({ pin: oldPhone.historyPin.value, mediaMode });
  await drive(oldPhone, newPhone);
}

/** Old phone with one undownloaded voice note from Bob in the 1:1 chat and one in the group. */
afterEach(() => useMediaStore.getState().setAutoDownloadPolicy("wifi"));

async function setup() {
  const phone = await createClientStack(unique("u-phone"), { media: true });
  const bob = await createClientStack(unique("u-bob"), { media: true });
  const carol = await createClientStack(unique("u-carol"), { media: true });
  const dmPhone = await chatWith(phone, bob);
  const dmBob = await chatWith(bob, phone);
  const gid = await group(phone, [bob, carol]);
  // The old phone never opens these voice notes (auto-download off), so they stay on the relay.
  useMediaStore.getState().setAutoDownloadPolicy("never");
  const dmVoice = await voice(bob, dmBob.id);
  const groupVoice = await voice(bob, gid, gid);
  await pumpAll([phone, bob, carol]);
  const dmMsg = content(phone, dmPhone.id).find((m) => m.kind === "voice")!;
  const gMsg = content(phone, gid).find((m) => m.kind === "voice")!;
  expect(dmMsg?.attachmentId).toBeTruthy();
  expect(gMsg?.attachmentId).toBeTruthy();
  for (const m of [dmMsg, gMsg]) expect((await phone.stores.attachmentStore.get(m.attachmentId!))?.transferState).not.toBe("available");
  const tablet = await createClientStack(unique("u-tab"), { linkFrom: phone, media: true });
  return { phone, bob, carol, tablet, dmPhone, gid, dmMsg, gMsg, dmVoice, groupVoice };
}

async function tabletMedia(x: Awaited<ReturnType<typeof setup>>) {
  const dmTablet = (await x.tablet.conversationStore.getByPeer(x.bob.userId))!;
  const dm = content(x.tablet, dmTablet.id).find((m) => m.kind === "voice")!;
  const g = content(x.tablet, x.gid).find((m) => m.kind === "voice")!;
  return { dm, g };
}

function decrypt(tablet: ClientStack, row: { mediaKey: Uint8Array; noncePrefix: Uint8Array; attachmentId: string; plainSizeBytes: number; chunkSize: number; chunkCount: number }) {
  return decryptFixedSlotCipherToPlaintext({
    key: row.mediaKey,
    noncePrefix: row.noncePrefix,
    attachmentId: row.attachmentId,
    plainSize: row.plainSizeBytes,
    chunkSize: row.chunkSize,
    chunkCount: row.chunkCount,
    fileBytes: tablet.mediaDownloads.get(row.attachmentId)!.bytes(),
  });
}

describe("server-e2e: undownloaded media in a chat-history transfer (round 1b follow-up)", () => {
  it(
    "still on the server: the old phone downloads it first; 1:1 and group media arrive playable",
    async () => {
      const x = await setup();
      await transfer(x.phone, x.tablet, "all");
      expect(x.tablet.historyTransfer.ui.getState().phase).toBe("done");
      for (const m of [x.dmMsg, x.gMsg]) expect((await x.phone.stores.attachmentStore.get(m.attachmentId!))?.transferState).toBe("available");
      const t = await tabletMedia(x);
      for (const [m, plain] of [
        [t.dm, x.dmVoice],
        [t.g, x.groupVoice],
      ] as const) {
        const row = (await x.tablet.stores.attachmentStore.get(m.attachmentId!))!;
        expect(row).toMatchObject({ transferState: "available", atRestEncrypted: true });
        expect([...decrypt(x.tablet, row)]).toEqual([...plain]);
      }
    },
    T,
  );

  it(
    "server copy deleted by the sender: the transfer still finishes and the new tablet marks both as 'unavailable'",
    async () => {
      const x = await setup();
      await x.bob.attachmentsApi.delete(x.dmMsg.attachmentId!);
      await x.bob.attachmentsApi.delete(x.gMsg.attachmentId!);
      await transfer(x.phone, x.tablet, "all");
      expect(x.tablet.historyTransfer.ui.getState().phase).toBe("done");
      expect(x.phone.historyTransfer.ui.getState().phase).toBe("done");
      const t = await tabletMedia(x);
      for (const m of [t.dm, t.g]) {
        expect((await x.tablet.stores.attachmentStore.get(m.attachmentId!))?.transferState).toBe("unavailable");
        expect(x.tablet.mediaDownloads.has(m.attachmentId!)).toBe(false);
      }
    },
    T,
  );

  it(
    "previews-only does not download anything on the old phone",
    async () => {
      const x = await setup();
      await transfer(x.phone, x.tablet, "previews");
      expect(x.tablet.historyTransfer.ui.getState().phase).toBe("done");
      for (const m of [x.dmMsg, x.gMsg]) expect((await x.phone.stores.attachmentStore.get(m.attachmentId!))?.transferState).not.toBe("available");
      const t = await tabletMedia(x);
      for (const m of [t.dm, t.g]) expect((await x.tablet.stores.attachmentStore.get(m.attachmentId!))?.transferState).not.toBe("available");
    },
    T,
  );
});

describe("server-e2e: SEC-109 history export never fetches this phone's OUTGOING media with its JWT", () => {
  it(
    "outgoing media whose local copy is missing is not downloaded or probed; incoming undownloaded media still is",
    async () => {
      const phone = await createClientStack(unique("u-phone"), { media: true });
      const bob = await createClientStack(unique("u-bob"), { media: true });
      const dmPhone = await chatWith(phone, bob);
      const dmBob = await chatWith(bob, phone);

      // Outgoing: the phone sends a voice note to Bob, then its local copy goes missing.
      await voice(phone, dmPhone.id);
      await pumpAll([phone, bob]);
      const outMsg = content(phone, dmPhone.id).find((m) => m.kind === "voice" && m.direction === "outgoing")!;
      expect(outMsg?.attachmentId).toBeTruthy();
      const outRow = (await phone.stores.attachmentStore.get(outMsg.attachmentId!))!;
      await phone.stores.attachmentStore.upsert({ ...outRow, transferState: "ready", localUri: undefined, atRestEncrypted: false });

      // Incoming: Bob sends a voice note that the phone never downloads.
      useMediaStore.getState().setAutoDownloadPolicy("never");
      await voice(bob, dmBob.id);
      await pumpAll([phone, bob]);
      const inMsg = content(phone, dmPhone.id).find((m) => m.kind === "voice" && m.direction === "incoming")!;
      expect(inMsg?.attachmentId).toBeTruthy();
      expect((await phone.stores.attachmentStore.get(inMsg.attachmentId!))?.transferState).not.toBe("available");

      const statusSpy = vi.spyOn(phone.attachmentsApi, "getStatus");
      const chunkSpy = vi.spyOn(phone.attachmentsApi, "getAnonymousChunk");
      const tablet = await createClientStack(unique("u-tab"), { linkFrom: phone, media: true });
      await transfer(phone, tablet, "all");
      expect(tablet.historyTransfer.ui.getState().phase).toBe("done");

      const touched = [...statusSpy.mock.calls, ...chunkSpy.mock.calls].map((c) => c[0]);
      expect(touched).not.toContain(outMsg.attachmentId);
      expect(touched).toContain(inMsg.attachmentId);
      expect((await phone.stores.attachmentStore.get(outMsg.attachmentId!))?.transferState).not.toBe("available");
      expect((await phone.stores.attachmentStore.get(inMsg.attachmentId!))?.transferState).toBe("available");
      statusSpy.mockRestore();
      chunkSpy.mockRestore();
    },
    T,
  );
});
