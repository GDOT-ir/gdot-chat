/**
 * Phase 3 round 1 — own-device sync against the real API + Postgres (server E2E).
 * Two devices of one account (Alice's phone + her linked tablet) and contacts with their own
 * devices. Every test registers fresh accounts; nothing depends on existing data.
 *
 *  1. a 1:1 text sent on one device shows on the other as OUR message (no badge), once;
 *  2. a chat started on the tablet appears on the phone;
 *  3. reading on one device clears the badge on the other (1:1) and marks group messages read;
 *  4. a group message sent on one device is OUR message on the other (not "incoming");
 *  5. a reaction sent on one device shows as ours on the other;
 *  6. 1:1 media sent on one device downloads on the other; the relay keeps it until then;
 *  7. a contact cannot forge sync messages (sent transcripts or read notices);
 *  8. a device with no other own device sends no sync traffic at all.
 */
import { describe, expect, it } from "vitest";

import { ensureConversation } from "@/lib/auth/start-conversation";
import { serializeReadSync, serializeSentTranscript } from "@/lib/protocol/own-sync";
import { serializeTextPayload } from "@/lib/protocol/payload";
import { createClientStack, pumpAll, type ClientStack } from "@/lib/test/server-e2e/client-stack";

const T = 180_000;
const unique = (who: string) => who + "-" + crypto.randomUUID().slice(0, 8);

async function chatWith(from: ClientStack, to: ClientStack) {
  return ensureConversation({ conversationStore: from.conversationStore, peerUserId: to.userId, peerUsername: to.username, peerDeviceId: to.deviceId });
}

const msgs = (s: ClientStack, conversationId: string) =>
  [...s.messageStore.messages.values()].filter((m) => m.conversationId === conversationId).sort((a, b) => a.createdAt - b.createdAt);

async function pair() {
  const phone = await createClientStack(unique("os-phone"), { media: true });
  const tablet = await createClientStack(unique("os-tab"), { linkFrom: phone, media: true });
  const bob = await createClientStack(unique("os-bob"), { media: true });
  const bobChatPhone = await chatWith(phone, bob);
  const bobChatTablet = await chatWith(tablet, bob);
  const bobSide = await chatWith(bob, phone);
  return { phone, tablet, bob, bobChatPhone, bobChatTablet, bobSide, all: [phone, tablet, bob] };
}

describe("own-device sync (server E2E)", () => {
  it(
    "1+3: a 1:1 text sent on the phone is OUR message on the tablet; reading on the phone clears the tablet's badge",
    async () => {
      const x = await pair();
      const text = "from phone " + crypto.randomUUID();
      await x.phone.syncService.sendOutgoing(x.bobChatPhone.id, text);
      await pumpAll(x.all);
      const onTablet = msgs(x.tablet, x.bobChatTablet.id).filter((m) => m.plaintext === text);
      expect(onTablet).toHaveLength(1);
      expect(onTablet[0]!.direction).toBe("outgoing");
      expect((await x.tablet.conversationStore.getById(x.bobChatTablet.id))?.unreadCount).toBe(0);
      expect(msgs(x.bob, x.bobSide.id).filter((m) => m.plaintext === text)).toHaveLength(1);
      // Same clientMessageId on both of our devices (the id everything else refers to).
      const onPhone = msgs(x.phone, x.bobChatPhone.id).find((m) => m.plaintext === text)!;
      expect(onTablet[0]!.clientId).toBe(onPhone.clientId);

      const replies = ["r1 " + crypto.randomUUID(), "r2 " + crypto.randomUUID()];
      for (const r of replies) await x.bob.syncService.sendOutgoing(x.bobSide.id, r);
      await pumpAll(x.all);
      expect((await x.tablet.conversationStore.getById(x.bobChatTablet.id))?.unreadCount).toBe(2);
      expect((await x.phone.conversationStore.getById(x.bobChatPhone.id))?.unreadCount).toBe(2);

      const incomingOnPhone = msgs(x.phone, x.bobChatPhone.id).filter((m) => m.direction === "incoming");
      expect(await x.phone.syncService.markMessagesRead(x.bobChatPhone.id, incomingOnPhone)).toBe(2);
      expect((await x.phone.conversationStore.getById(x.bobChatPhone.id))?.unreadCount).toBe(0);
      await x.phone.syncService.flushReadSync();
      await pumpAll(x.all);
      expect((await x.tablet.conversationStore.getById(x.bobChatTablet.id))?.unreadCount).toBe(0);
      for (const m of msgs(x.tablet, x.bobChatTablet.id).filter((m) => m.direction === "incoming")) {
        expect(await x.tablet.ownSyncStore.isRead(m.id)).toBe(true);
      }
      // Bob never sees our read notices (they go to our own devices only).
      expect(msgs(x.bob, x.bobSide.id).every((m) => !m.plaintext.includes("sync_read"))).toBe(true);
    },
    T,
  );

  it(
    "2: a chat started on the tablet appears on the phone with our message",
    async () => {
      const phone = await createClientStack(unique("os2-phone"));
      const tablet = await createClientStack(unique("os2-tab"), { linkFrom: phone });
      const carol = await createClientStack(unique("os2-carol"));
      expect(await phone.conversationStore.getByPeer(carol.userId)).toBeNull();
      const chat = await chatWith(tablet, carol);
      const text = "hi carol " + crypto.randomUUID();
      await tablet.syncService.sendOutgoing(chat.id, text);
      await pumpAll([phone, tablet, carol]);
      const conv = await phone.conversationStore.getByPeer(carol.userId);
      expect(conv).not.toBeNull();
      expect(conv!.unreadCount).toBe(0);
      const mine = msgs(phone, conv!.id);
      expect(mine.map((m) => [m.direction, m.plaintext])).toEqual([["outgoing", text]]);
    },
    T,
  );

  it(
    "3+4: group — a message sent on the phone is ours on the tablet; reading a member's message on the tablet marks it read on the phone",
    async () => {
      const phone = await createClientStack(unique("os4-phone"));
      const tablet = await createClientStack(unique("os4-tab"), { linkFrom: phone });
      const bob = await createClientStack(unique("os4-bob"));
      const g = await phone.groupsApi.create({ memberUserIds: [bob.userId] });
      await phone.groupSyncService.syncGroup(g.id, g);
      for (const s of [tablet, bob]) await s.syncService.syncGroups();
      await pumpAll([phone, tablet, bob]);

      const mine = "group from phone " + crypto.randomUUID();
      await phone.syncService.sendGroupOutgoing(g.id, mine);
      await pumpAll([phone, tablet, bob]);
      expect(tablet.groupOwnTexts(g.id)).toContain(mine);
      expect(tablet.groupTexts(g.id)).not.toContain(mine);
      expect(bob.groupTexts(g.id)).toContain(mine);
      const ownCopy = msgs(tablet, g.id).find((m) => m.plaintext === mine)!;
      const original = msgs(phone, g.id).find((m) => m.plaintext === mine)!;
      expect(ownCopy.clientId).toBe(original.clientId);

      const theirs = "group from bob " + crypto.randomUUID();
      await bob.syncService.sendGroupOutgoing(g.id, theirs);
      await pumpAll([phone, tablet, bob]);
      const onTablet = msgs(tablet, g.id).filter((m) => m.plaintext === theirs);
      const onPhone = msgs(phone, g.id).find((m) => m.plaintext === theirs)!;
      expect(await phone.ownSyncStore.isRead(onPhone.id)).toBe(false);
      expect(await tablet.syncService.markMessagesRead(g.id, onTablet)).toBe(1);
      await tablet.syncService.flushReadSync();
      await pumpAll([phone, tablet, bob]);
      expect(await phone.ownSyncStore.isRead(onPhone.id)).toBe(true);
    },
    T,
  );

  it(
    "5: a reaction sent on the phone shows as ours on the tablet",
    async () => {
      const x = await pair();
      const text = "react to me " + crypto.randomUUID();
      await x.bob.syncService.sendOutgoing(x.bobSide.id, text);
      await pumpAll(x.all);
      const onPhone = msgs(x.phone, x.bobChatPhone.id).find((m) => m.plaintext === text)!;
      const onTablet = msgs(x.tablet, x.bobChatTablet.id).find((m) => m.plaintext === text)!;
      await x.phone.syncService.sendReaction({
        conversationId: x.bobChatPhone.id,
        targetServerEnvelopeId: onPhone.serverEnvelopeId!,
        targetClientMessageId: onPhone.clientId,
        emoji: "🔥",
        op: "add",
      });
      await pumpAll(x.all);
      const reactions = await x.tablet.stores.reactionStore.listForMessage(onTablet.id);
      expect(reactions).toEqual([{ emoji: "🔥", users: [x.phone.userId], count: 1 }]);
    },
    T,
  );

  it(
    "6: 1:1 media sent on the phone downloads on the tablet; the relay keeps it until our tablet has it",
    async () => {
      const x = await pair();
      const bytes = crypto.getRandomValues(new Uint8Array(9_000));
      const uri = "mem://pick-" + crypto.randomUUID();
      x.phone.mediaFiles.set(uri, bytes);
      await x.phone.syncService.sendOutgoingMedia(x.bobChatPhone.id, {
        uri,
        kind: "file",
        mimeType: "application/x-thing",
        fileName: "data.bin",
        allowUnchecked: true,
      });
      // Bob downloads first: the blob must survive for Alice's tablet.
      await x.bob.syncService.pullPending();
      const bobRow = msgs(x.bob, x.bobSide.id).find((m) => m.kind === "file")!;
      await x.bob.mediaTransfer!.downloadAttachment(bobRow.attachmentId!).catch(() => undefined);
      for (let i = 0; i < 40 && (await x.bob.stores.attachmentStore.get(bobRow.attachmentId!))?.transferState !== "available"; i++) {
        await new Promise((r) => setTimeout(r, 50));
      }
      expect((await x.bob.attachmentsApi.getStatus(bobRow.attachmentId!)).status).toBe("ready");

      await pumpAll(x.all);
      const mine = msgs(x.tablet, x.bobChatTablet.id).find((m) => m.kind === "file")!;
      expect(mine.direction).toBe("outgoing");
      for (let i = 0; i < 60 && (await x.tablet.stores.attachmentStore.get(mine.attachmentId!))?.transferState !== "available"; i++) {
        if ((await x.tablet.stores.attachmentStore.get(mine.attachmentId!))?.transferState === "failed") {
          await x.tablet.mediaTransfer!.downloadAttachment(mine.attachmentId!).catch(() => undefined);
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      const row = (await x.tablet.stores.attachmentStore.get(mine.attachmentId!))!;
      expect(row.transferState).toBe("available");
      expect(row.fileName).toBe("data.bin");
      // Everyone tracked is done → the relay deleted the blob.
      await expect(x.bob.attachmentsApi.getAnonymousChunk(mine.attachmentId!, 0, "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB=")).rejects.toMatchObject({ status: 404 });
    },
    T,
  );

  it(
    "7: a contact cannot forge sync messages",
    async () => {
      const x = await pair();
      const real = "real " + crypto.randomUUID();
      await x.bob.syncService.sendOutgoing(x.bobSide.id, real);
      await pumpAll(x.all);
      const target = msgs(x.phone, x.bobChatPhone.id).find((m) => m.plaintext === real)!;
      const bobConv = (await x.bob.conversationStore.getById(x.bobSide.id))!;
      const forgedText = "forged " + crypto.randomUUID();
      await x.bob.syncService.encryptAndPost(
        bobConv,
        serializeSentTranscript({ to: x.bob.userId, ts: Date.now(), inner: serializeTextPayload(forgedText, crypto.randomUUID()) }),
      );
      await x.bob.syncService.encryptAndPost(
        bobConv,
        serializeReadSync([{ c: x.bob.userId, s: x.bob.userId, m: target.clientId!, a: Date.now() }]),
      );
      await pumpAll(x.all);
      for (const s of [x.phone, x.tablet]) {
        expect([...s.messageStore.messages.values()].some((m) => m.plaintext.includes("forged") || m.plaintext.includes("sync_"))).toBe(false);
      }
      expect(await x.phone.ownSyncStore.isRead(target.id)).toBe(false);
      expect((await x.phone.conversationStore.getById(x.bobChatPhone.id))?.unreadCount).toBe(1);
    },
    T,
  );

  it(
    "8: an account with one device sends no sync traffic",
    async () => {
      const solo = await createClientStack(unique("os8-solo"));
      const bob = await createClientStack(unique("os8-bob"));
      const chat = await chatWith(solo, bob);
      const back = await chatWith(bob, solo);
      const posted: string[] = [];
      const api = solo.messagesApi as unknown as { send: (r: { recipientUserId: string }) => Promise<unknown> };
      const orig = api.send.bind(api);
      api.send = async (r) => {
        posted.push(r.recipientUserId);
        return orig(r as never);
      };
      await solo.syncService.sendOutgoing(chat.id, "hello " + crypto.randomUUID());
      await bob.syncService.sendOutgoing(back.id, "hey " + crypto.randomUUID());
      await pumpAll([solo, bob]);
      const incoming = msgs(solo, chat.id).filter((m) => m.direction === "incoming");
      await solo.syncService.markMessagesRead(chat.id, incoming);
      await solo.syncService.flushReadSync();
      await pumpAll([solo, bob]);
      expect(posted.every((u) => u === bob.userId)).toBe(true);
    },
    T,
  );

  it(
    "9 (P2-01): disappearing messages — reading on one own device starts the clock on sibling devices (1:1 and group)",
    async () => {
      // 1:1: Bob sends disappearing text to Alice (phone + tablet).
      const x = await pair();
      await x.bob.disappearing.setConversationTimer(x.bobSide.id, 300);
      await pumpAll(x.all);
      const dmText = "ephemeral-dm-" + crypto.randomUUID();
      await x.bob.syncService.sendOutgoing(x.bobSide.id, dmText);
      await pumpAll(x.all);
      expect(msgs(x.phone, x.bobChatPhone.id).map((m) => m.plaintext)).toContain(dmText);
      expect(msgs(x.tablet, x.bobChatTablet.id).map((m) => m.plaintext)).toContain(dmText);

      // Alice reads on her phone ONLY; tablet never opens the chat.
      const incomingOnPhone = msgs(x.phone, x.bobChatPhone.id).filter((m) => m.direction === "incoming" && m.kind !== "system");
      expect(await x.phone.syncService.markMessagesRead(x.bobChatPhone.id, incomingOnPhone)).toBe(1);
      await x.phone.syncService.flushReadSync();
      await pumpAll(x.all);

      // 299 s later: still present on tablet; 301 s later: purged on BOTH phone and tablet (no 4-week wait).
      for (const s of [x.phone, x.tablet]) {
        s.disappearingClock.offsetMs += 299_000;
        await s.disappearing.sweep();
      }
      expect(msgs(x.tablet, x.bobChatTablet.id).map((m) => m.plaintext)).toContain(dmText);
      for (const s of [x.phone, x.tablet]) {
        s.disappearingClock.offsetMs += 2_000;
        await s.disappearing.sweep();
      }
      expect(msgs(x.phone, x.bobChatPhone.id).filter((m) => m.kind !== "system")).toEqual([]);
      expect(msgs(x.tablet, x.bobChatTablet.id).filter((m) => m.kind !== "system")).toEqual([]);

      // Group: Alice (phone + tablet) and Bob; Bob sends disappearing message; tablet reads → phone expires on schedule.
      const g = await x.phone.groupsApi.create({ memberUserIds: [x.bob.userId] });
      await x.phone.groupSyncService.syncGroup(g.id, g);
      for (const s of [x.tablet, x.bob]) await s.syncService.syncGroups();
      await pumpAll(x.all);
      await x.phone.disappearing.setGroupTimer(g.id, 300);
      await pumpAll(x.all);

      const grpText = "ephemeral-grp-" + crypto.randomUUID();
      await x.bob.syncService.sendGroupOutgoing(g.id, grpText);
      await pumpAll(x.all);
      const grpOnTablet = msgs(x.tablet, g.id).filter((m) => m.plaintext === grpText);
      expect(await x.tablet.syncService.markMessagesRead(g.id, grpOnTablet)).toBe(1);
      await x.tablet.syncService.flushReadSync();
      await pumpAll(x.all);

      for (const s of [x.phone, x.tablet]) {
        s.disappearingClock.offsetMs += 301_000;
        await s.disappearing.sweep();
      }
      expect(msgs(x.phone, g.id).map((m) => m.plaintext)).not.toContain(grpText);
      expect(msgs(x.tablet, g.id).map((m) => m.plaintext)).not.toContain(grpText);
    },
    T,
  );

  it(
    "10 (P2-01): offline sibling device coming online after disappearing expiry purges immediately on pull",
    async () => {
      const x = await pair();
      await x.bob.disappearing.setConversationTimer(x.bobSide.id, 300);
      await pumpAll(x.all);

      const text = "offline-expired-" + crypto.randomUUID();
      await x.bob.syncService.sendOutgoing(x.bobSide.id, text);
      // Only Alice's phone is online: it receives and reads the message and sends sync_read.
      await x.phone.syncService.pullPending();
      const incoming = msgs(x.phone, x.bobChatPhone.id).filter((m) => m.direction === "incoming" && m.kind !== "system");
      expect(incoming).toHaveLength(1);
      const clientId = incoming[0]!.clientId;
      await x.phone.syncService.markMessagesRead(x.bobChatPhone.id, incoming);
      await x.phone.syncService.flushReadSync();

      // Tablet was offline for 10 min (past the 5-min timer), then comes online and pulls.
      x.tablet.disappearingClock.offsetMs += 600_000;
      await x.tablet.syncService.pullPending();

      // Message is immediately purged and tombstoned without needing a separate sweep().
      expect(msgs(x.tablet, x.bobChatTablet.id).filter((m) => m.kind !== "system")).toEqual([]);
      expect(await x.tablet.disappearing.isGone({ clientId })).toBe(true);
    },
    T,
  );
});
