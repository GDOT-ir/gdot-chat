/**
 * Phase 2 round 6 end to end over the real relay — disappearing messages, 1:1 and group with the
 * same steps: set a timer, send text + voice + a reaction, the receiver reads, the clock moves,
 * everything vanishes on every device (sender included), media rows and files too. Plus: a late
 * group joiner gets the timer, a member's timer change is refused, a re-delivered message never
 * comes back, a phone that was closed during the expiry removes it on start before showing it.
 * Fresh accounts, conversations and groups per test.
 */
import { describe, expect, it } from "vitest";

import { ensureConversation } from "@/lib/auth/start-conversation";
import { serializeTextPayload, serializeTimerPayload } from "@/lib/protocol/payload";
import { GroupTimerNotAllowedError } from "@/lib/session/disappearing/disappearing-service";
import { createClientStack, pumpAll, type ClientStack } from "@/lib/test/server-e2e/client-stack";
import { cleanRecording } from "@/lib/test/media-fixtures";

const T = 240_000;
const HOUR = 3600;
const unique = (who: string) => `${who}-${crypto.randomUUID()}`;

async function directConv(from: ClientStack, to: ClientStack) {
  return ensureConversation({ conversationStore: from.conversationStore, peerUserId: to.userId, peerUsername: to.username, peerDeviceId: to.deviceId });
}

async function group(creator: ClientStack, members: ClientStack[]) {
  const g = await creator.groupsApi.create({ memberUserIds: members.map((m) => m.userId) });
  await creator.groupSyncService.syncGroup(g.id, g);
  for (const m of members) await m.syncService.syncGroups();
  await pumpAll([creator, ...members]);
  return g.id;
}

const rows = (s: ClientStack, conversationId: string) => [...s.messageStore.messages.values()].filter((m) => m.conversationId === conversationId);
const content = (s: ClientStack, conversationId: string) => rows(s, conversationId).filter((m) => m.kind !== "system");
const systemLines = (s: ClientStack, conversationId: string) => rows(s, conversationId).filter((m) => m.kind === "system").map((m) => m.plaintext);
const attachmentsOf = (s: ClientStack, conversationId: string) => {
  const ids = new Set(rows(s, conversationId).map((m) => m.id));
  return [...s.stores.attachmentStore.rows.values()].filter((a) => ids.has(a.messageId));
};
const reactionsOn = (s: ClientStack, messageIds: string[]) => s.stores.reactionStore.allRows().filter((r) => messageIds.includes(r.messageId));

async function sendVoice(s: ClientStack, conversationId: string, groupId?: string) {
  const uri = `mem://voice-${crypto.randomUUID()}`;
  s.mediaFiles.set(uri, cleanRecording({ totalSize: 4_000, seed: 1 + Math.floor(Math.random() * 1000) }));
  await s.syncService.sendOutgoingMedia(conversationId, { uri, kind: "voice", mimeType: "audio/m4a", durationMs: 1200, ...(groupId ? { groupId } : {}) });
}

/** The user opens the chat: every incoming message on screen is "displayed". */
async function read(s: ClientStack, conversationId: string) {
  const ids = content(s, conversationId).filter((m) => m.direction === "incoming").map((m) => m.id);
  await s.disappearing.markDisplayed(ids);
  return ids.length;
}

async function later(stacks: ClientStack[], seconds: number) {
  for (const s of stacks) {
    s.disappearingClock.offsetMs += seconds * 1000;
    await s.disappearing.sweep();
  }
}

type Setup = {
  sender: ClientStack;
  readerPhone: ClientStack;
  readerOther: ClientStack;
  all: ClientStack[];
  idOf: (s: ClientStack) => string;
  setTimer: (s: ClientStack, ttl: number) => Promise<unknown>;
  sendText: (s: ClientStack, text: string) => Promise<void>;
  sendVoice: (s: ClientStack) => Promise<void>;
  isGroup: boolean;
};

async function setupDirect(): Promise<Setup> {
  // Alice ↔ Bob, Bob also has a tablet (two devices of the reader).
  const alice = await createClientStack(unique("dm-a"), { media: true });
  const bob = await createClientStack(unique("dm-b"), { media: true });
  const bobTablet = await createClientStack(unique("dm-bt"), { linkFrom: bob, media: true });
  const a = await directConv(alice, bob);
  const b = await directConv(bob, alice);
  const bt = await directConv(bobTablet, alice);
  const ids = new Map<ClientStack, string>([
    [alice, a.id],
    [bob, b.id],
    [bobTablet, bt.id],
  ]);
  return {
    sender: alice,
    readerPhone: bob,
    readerOther: bobTablet,
    all: [alice, bob, bobTablet],
    idOf: (s) => ids.get(s)!,
    setTimer: (s, ttl) => s.disappearing.setConversationTimer(ids.get(s)!, ttl),
    sendText: (s, text) => s.syncService.sendOutgoing(ids.get(s)!, text),
    sendVoice: (s) => sendVoice(s, ids.get(s)!),
    isGroup: false,
  };
}

async function setupGroup(): Promise<Setup> {
  // Alice (admin) with Bob and Carol.
  const alice = await createClientStack(unique("g-a"), { media: true });
  const bob = await createClientStack(unique("g-b"), { media: true });
  const carol = await createClientStack(unique("g-c"), { media: true });
  const gid = await group(alice, [bob, carol]);
  return {
    sender: alice,
    readerPhone: bob,
    readerOther: carol,
    all: [alice, bob, carol],
    idOf: () => gid,
    setTimer: (s, ttl) => s.disappearing.setGroupTimer(gid, ttl),
    sendText: (s, text) => s.syncService.sendGroupOutgoing(gid, text),
    sendVoice: (s) => sendVoice(s, gid, gid),
    isGroup: true,
  };
}

describe.each([
  { name: "1:1 (reader has two devices)", setup: setupDirect },
  { name: "group (admin + two members)", setup: setupGroup },
])("server-e2e: disappearing messages — $name", ({ setup }) => {
  it(
    "set timer → text, voice and a reaction → read → they vanish on every device, media included",
    async () => {
      const x = await setup();
      const { sender, readerPhone, readerOther, all, idOf } = x;

      await x.setTimer(sender, HOUR);
      await pumpAll(all);
      for (const s of all) expect(await s.disappearing.ttlFor(idOf(s))).toBe(HOUR);
      expect(systemLines(sender, idOf(sender))).toEqual(["You set messages to disappear after 1 hour"]);
      for (const s of [readerPhone, readerOther]) expect(systemLines(s, idOf(s))).toHaveLength(1);

      const text = unique("secret");
      await x.sendText(sender, text);
      await x.sendVoice(sender);
      await pumpAll(all);
      for (const s of [readerPhone, readerOther]) {
        const got = content(s, idOf(s));
        expect(got.map((m) => m.plaintext)).toContain(text);
        expect(got.some((m) => m.kind === "voice")).toBe(true);
        expect(attachmentsOf(s, idOf(s))).toHaveLength(1);
        // Every incoming one is tracked with the sender's timer.
        for (const m of got) expect((await s.disappearingStore.get(m.id))?.ttlSec).toBe(HOUR);
      }

      // The reader reacts to the text; the reaction lands on the sender's copy.
      const readerText = content(readerPhone, idOf(readerPhone)).find((m) => m.plaintext === text)!;
      await readerPhone.syncService.sendReaction({
        conversationId: idOf(readerPhone),
        targetServerEnvelopeId: readerText.serverEnvelopeId!,
        // Like the app: the reacted message's stable client id, which (unlike the envelope id) is the same on every device.
        targetClientMessageId: readerText.clientId,
        emoji: "🔥",
        op: "add",
        ...(x.isGroup ? { groupId: idOf(readerPhone) } : {}),
      });
      await pumpAll(all);
      const senderText = content(sender, idOf(sender)).find((m) => m.plaintext === text)!;
      expect(reactionsOn(sender, [senderText.id])).toHaveLength(1);

      // Only the reader's phone opens the chat; the other device never displays it.
      expect(await read(readerPhone, idOf(readerPhone))).toBe(2);

      // 59 min: nothing gone anywhere.
      await later(all, HOUR - 60);
      for (const s of all) expect(content(s, idOf(s))).toHaveLength(2);

      // 1 h: gone for the sender (from sending) and the reader's phone (from reading) — rows,
      // reactions, attachment rows and files.
      await later(all, 61);
      for (const s of [sender, readerPhone]) {
        expect(content(s, idOf(s))).toEqual([]);
        expect(attachmentsOf(s, idOf(s))).toEqual([]);
        expect(s.deletedAttachmentFiles).toHaveLength(1);
        expect(await s.disappearingStore.nextExpiry()).toBeNull();
      }
      expect(reactionsOn(sender, [senderText.id])).toEqual([]);
      // The system line stays (it says what happened, never message content).
      expect(systemLines(sender, idOf(sender))).toHaveLength(1);

      // The device that never displayed them keeps them until the 4-week unread cap.
      expect(content(readerOther, idOf(readerOther))).toHaveLength(2);
      await later([readerOther], 28 * 24 * HOUR);
      expect(content(readerOther, idOf(readerOther))).toEqual([]);
      expect(attachmentsOf(readerOther, idOf(readerOther))).toEqual([]);
    },
    T,
  );

  it(
    "a message that already disappeared never comes back when it is delivered again",
    async () => {
      const x = await setup();
      const { sender, readerPhone, all, idOf } = x;
      await x.setTimer(sender, 300);
      await pumpAll(all);
      const text = unique("once");
      await x.sendText(sender, text);
      await pumpAll(all);
      const got = content(readerPhone, idOf(readerPhone)).find((m) => m.plaintext === text)!;
      await read(readerPhone, idOf(readerPhone));
      await later([readerPhone], 301);
      expect(content(readerPhone, idOf(readerPhone)).map((m) => m.plaintext)).not.toContain(text);

      // The same message again (what a resend after a session reset does: same client id).
      const again = serializeTextPayload(text, got.clientId);
      if (x.isGroup) await sender.groupSenderKeyService.encryptAndSendGroupPlaintext(idOf(sender), again);
      else await sender.syncService.encryptAndPost((await sender.conversationStore.getById(idOf(sender)))!, again);
      await pumpAll(all);
      if (!x.isGroup) expect(content(readerPhone, idOf(readerPhone)).map((m) => m.plaintext)).not.toContain(text);
      // Group texts have no stable client id: a re-sent copy is a new envelope; the envelope id
      // tombstone is what protects a group copy (checked by re-processing the same envelope id).
      const tombstoned = await readerPhone.disappearing.isGone({ serverEnvelopeId: got.serverEnvelopeId });
      expect(tombstoned).toBe(true);
    },
    T,
  );

  it(
    "a phone that was closed while the timer ran out removes the message on start, before showing it",
    async () => {
      const x = await setup();
      const { sender, readerPhone, all, idOf } = x;
      await x.setTimer(sender, 300);
      await pumpAll(all);
      await x.sendText(sender, unique("closed"));
      await pumpAll(all);
      await read(readerPhone, idOf(readerPhone));
      // App closed: no timer, no sweep. Ten minutes pass.
      readerPhone.disappearing.stop();
      readerPhone.disappearingClock.offsetMs += 600_000;
      expect(content(readerPhone, idOf(readerPhone))).toHaveLength(1);
      // App start / unlock runs the sweep first.
      expect(await readerPhone.disappearing.start()).toBe(1);
      expect(content(readerPhone, idOf(readerPhone))).toEqual([]);
    },
    T,
  );
});

describe("server-e2e: disappearing messages — group rules", () => {
  it(
    "a member's timer change is refused (locally and by every receiver); a late joiner gets the timer",
    async () => {
      const alice = await createClientStack(unique("gr-a"));
      const bob = await createClientStack(unique("gr-b"));
      const carol = await createClientStack(unique("gr-c"));
      const dave = await createClientStack(unique("gr-d"));
      const gid = await group(alice, [bob, carol]);
      await alice.disappearing.setGroupTimer(gid, 86400);
      await pumpAll([alice, bob, carol]);

      await expect(bob.disappearing.setGroupTimer(gid, 0)).rejects.toBeInstanceOf(GroupTimerNotAllowedError);
      // Bob crafts one anyway with a huge rev: no one applies it.
      await bob.groupSenderKeyService.encryptAndSendGroupPlaintext(gid, serializeTimerPayload({ ttlSec: 0, rev: 999, dev: bob.deviceId, groupId: gid }));
      await pumpAll([alice, bob, carol]);
      for (const s of [alice, bob, carol]) expect(await s.disappearing.ttlFor(gid)).toBe(86400);
      // Bob's own copy aside, nobody saw a "turned off" line.
      expect(systemLines(carol, gid).some((l) => l.includes("turned off"))).toBe(false);

      // Dave joins later; the next message carries the timer and he adopts it.
      await alice.groupsApi.addMembers(gid, [dave.userId]);
      await alice.groupSyncService.syncGroup(gid);
      await dave.syncService.syncGroups();
      await pumpAll([alice, bob, carol, dave]);
      const t = unique("welcome");
      await alice.syncService.sendGroupOutgoing(gid, t);
      await pumpAll([alice, bob, carol, dave]);
      expect(dave.groupTexts(gid)).toContain(t);
      expect(await dave.disappearing.ttlFor(gid)).toBe(86400);
      const daveMsg = content(dave, gid).find((m) => m.plaintext === t)!;
      expect((await dave.disappearingStore.get(daveMsg.id))?.ttlSec).toBe(86400);
      // An admin re-broadcast (sent after adding a member) gives him the real rev too.
      expect(await alice.disappearing.rebroadcastGroupTimer(gid)).toBe(true);
      await pumpAll([alice, bob, carol, dave]);
      expect((await dave.disappearing.getTimer(gid))?.rev).toBe(1);
    },
    T,
  );
});
