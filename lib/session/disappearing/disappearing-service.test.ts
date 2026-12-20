/**
 * Phase 2 round 6 unit: timer changes (1:1 and group), admin rule, rev races, adopting a stamped
 * timer, re-broadcast, the in-app scheduler. In-memory stores, fresh ids per test.
 */
import { randomUUID } from "node:crypto";

import { describe, expect, it, vi } from "vitest";

import { MemoryGroupStore } from "@/lib/db/group-store";
import { parseSignalPlaintext } from "@/lib/protocol/payload";
import { MemoryAttachmentStore, MemoryConversationStore, MemoryMessageStore, MemoryReactionStore } from "@/lib/test/memory-stores";

import { DISAPPEARING_MAX_TIMER_MS, DisappearingService, GroupTimerNotAllowedError } from "./disappearing-service";
import { MemoryDisappearingStore } from "./disappearing-store";

async function rig(opts: { myRole?: "admin" | "member" } = {}) {
  let now = 1_700_000_000_000 + Math.floor(Math.random() * 1e9);
  const me = { userId: randomUUID(), deviceId: randomUUID() };
  const admin = { userId: randomUUID(), deviceId: randomUUID() };
  const member = { userId: randomUUID(), deviceId: randomUUID() };
  const messages = new MemoryMessageStore();
  const conversations = new MemoryConversationStore();
  const groups = new MemoryGroupStore();
  const store = new MemoryDisappearingStore();
  const peerUserId = randomUUID();
  const chatId = randomUUID();
  await conversations.upsert({ id: chatId, peerUserId, peerUsername: "bob", peerDeviceId: randomUUID(), lastMessagePreview: "", lastMessageAt: 0, unreadCount: 0 });
  const groupId = randomUUID();
  const myRole = opts.myRole ?? "admin";
  await groups.upsertGroup({
    id: groupId,
    encryptedMetadata: null,
    createdByUserId: myRole === "admin" ? me.userId : admin.userId,
    createdAt: now,
    myRole,
    lastMessagePreview: "",
    lastMessageAt: 0,
    unreadCount: 0,
  });
  for (const [u, role] of [
    [me, myRole],
    [admin, "admin"],
    [member, "member"],
  ] as const) {
    await groups.upsertMember({ groupId, userId: u.userId, username: u.userId.slice(0, 4), role, joinedAt: now, leftAt: null });
  }
  const timers: { fn: () => void; ms: number }[] = [];
  const sentDirect: string[] = [];
  const sentGroup: string[] = [];
  const svc = new DisappearingService({
    store,
    messageStore: messages,
    reactionStore: new MemoryReactionStore(),
    attachmentStore: new MemoryAttachmentStore(),
    conversationStore: conversations,
    groupStore: groups,
    localIdentity: async () => me,
    sendDirect: async (_c, p) => void sentDirect.push(p),
    sendGroup: async (_g, p) => void sentGroup.push(p),
    displayName: async (uid) => (uid === peerUserId ? "Bob" : null),
    now: () => now,
    setTimer: (fn, ms) => {
      timers.push({ fn, ms });
      return timers.length;
    },
    clearTimer: () => undefined,
  });
  const flush = () => new Promise((r) => setTimeout(r, 0));
  return { svc, store, messages, me, admin, member, chatId, peerUserId, groupId, sentDirect, sentGroup, timers, flush, advance: (ms: number) => void (now += ms), now: () => now };
}

const systemLines = (r: Awaited<ReturnType<typeof rig>>, id: string) =>
  [...r.messages.messages.values()].filter((m) => m.conversationId === id && m.kind === "system").map((m) => m.plaintext);

describe("1:1 timer", () => {
  it("setting it stores rev 1, shows a system line and sends a timer message naming the contact", async () => {
    const r = await rig();
    const st = await r.svc.setConversationTimer(r.chatId, 86400);
    expect(st).toMatchObject({ ttlSec: 86400, rev: 1, dev: r.me.deviceId });
    expect(systemLines(r, r.chatId)).toEqual(["You set messages to disappear after 1 day"]);
    const sent = parseSignalPlaintext(r.sentDirect[0]!);
    expect(sent).toMatchObject({ kind: "timer", payload: { ttlSec: 86400, rev: 1, peerUserId: r.peerUserId } });
    expect(await r.svc.ttlFor(r.chatId)).toBe(86400);
    expect((await r.svc.setConversationTimer(r.chatId, 0)).rev).toBe(2);
  });

  it("incoming: newer rev applies with the contact's name; older / equal ones are ignored", async () => {
    const r = await rig();
    const from = { userId: r.peerUserId, deviceId: randomUUID() };
    const t = (rev: number, ttlSec: number, dev = "m") => ({ v: 1 as const, t: "timer" as const, ttlSec, rev, dev });
    expect(await r.svc.applyIncomingTimer(t(2, 3600), { conversationId: r.chatId, isGroup: false }, from)).toBe(true);
    expect(await r.svc.applyIncomingTimer(t(1, 300), { conversationId: r.chatId, isGroup: false }, from)).toBe(false);
    expect(await r.svc.applyIncomingTimer(t(2, 300, "a"), { conversationId: r.chatId, isGroup: false }, from)).toBe(false);
    expect(await r.svc.applyIncomingTimer(t(2, 300, "z"), { conversationId: r.chatId, isGroup: false }, from)).toBe(true);
    expect(await r.svc.ttlFor(r.chatId)).toBe(300);
    expect(systemLines(r, r.chatId)).toEqual(["Bob set messages to disappear after 1 hour", "Bob set messages to disappear after 5 minutes"]);
    // Our next change outranks what we have seen.
    expect((await r.svc.setConversationTimer(r.chatId, 0)).rev).toBe(3);
  });

  it("a stamped message adopts its timer where none is known (rev 0: any timer message wins)", async () => {
    const r = await rig();
    await r.svc.trackIncoming({ id: randomUUID(), conversationId: r.chatId, isGroup: false }, 604800, r.now());
    expect(await r.svc.getTimer(r.chatId)).toMatchObject({ ttlSec: 604800, rev: 0 });
    expect(systemLines(r, r.chatId)).toEqual([]);
    await r.svc.applyIncomingTimer({ v: 1, t: "timer", ttlSec: 0, rev: 1, dev: "x" }, { conversationId: r.chatId, isGroup: false }, { userId: r.peerUserId, deviceId: "x" });
    expect(await r.svc.ttlFor(r.chatId)).toBe(0);
    // Known timer: a stamp never overrides it.
    await r.svc.trackIncoming({ id: randomUUID(), conversationId: r.chatId, isGroup: false }, 300, r.now());
    expect(await r.svc.ttlFor(r.chatId)).toBe(0);
  });
});

describe("group timer (admins only)", () => {
  it("an admin sets it through the group channel; re-broadcast repeats the same rev", async () => {
    const r = await rig();
    await r.svc.setGroupTimer(r.groupId, 3600);
    expect(parseSignalPlaintext(r.sentGroup[0]!)).toMatchObject({ kind: "timer", payload: { ttlSec: 3600, rev: 1, groupId: r.groupId } });
    expect(await r.svc.rebroadcastGroupTimer(r.groupId)).toBe(true);
    expect(r.sentGroup[1]).toBe(r.sentGroup[0]);
    expect(await r.svc.canChangeTimer(r.groupId, true)).toBe(true);
  });

  it("a member cannot set it (refused locally, nothing sent) and cannot re-broadcast", async () => {
    const r = await rig({ myRole: "member" });
    await expect(r.svc.setGroupTimer(r.groupId, 3600)).rejects.toBeInstanceOf(GroupTimerNotAllowedError);
    expect(r.sentGroup).toEqual([]);
    expect(await r.svc.rebroadcastGroupTimer(r.groupId)).toBe(false);
    expect(await r.svc.canChangeTimer(r.groupId, true)).toBe(false);
    expect(await r.svc.getTimer(r.groupId)).toBeNull();
  });

  it("incoming: an admin's change applies, a non-admin's is rejected", async () => {
    const r = await rig({ myRole: "member" });
    const target = { conversationId: r.groupId, isGroup: true };
    expect(await r.svc.applyIncomingTimer({ v: 1, t: "timer", ttlSec: 300, rev: 5, dev: "m" }, target, r.member)).toBe(false);
    expect(await r.svc.getTimer(r.groupId)).toBeNull();
    expect(await r.svc.applyIncomingTimer({ v: 1, t: "timer", ttlSec: 3600, rev: 1, dev: "a" }, target, r.admin)).toBe(true);
    expect(await r.svc.ttlFor(r.groupId)).toBe(3600);
    expect(systemLines(r, r.groupId)).toHaveLength(1);
  });
});

describe("scheduler", () => {
  it("arms a timer for the next expiry (at most 60 s), sweeps when it fires; stop() disarms", async () => {
    const r = await rig();
    const id = randomUUID();
    await r.messages.insert({ id, clientId: randomUUID(), conversationId: r.chatId, direction: "outgoing", kind: "text", plaintext: "x", status: "sent", senderDeviceId: r.me.deviceId, createdAt: r.now() });
    await r.svc.trackOutgoing({ id, conversationId: r.chatId, isGroup: false }, 300, r.now());
    await r.flush();
    expect(r.timers.at(-1)!.ms).toBe(DISAPPEARING_MAX_TIMER_MS);
    r.advance(300_000);
    const changed = vi.fn();
    r.svc.onChange(changed);
    r.timers.at(-1)!.fn();
    await r.flush();
    await r.flush();
    expect(r.messages.messages.has(id)).toBe(false);
    expect(changed).toHaveBeenCalledWith([r.chatId]);
    const before = r.timers.length;
    r.svc.stop();
    await r.svc.trackOutgoing({ id: randomUUID(), conversationId: r.chatId, isGroup: false }, 300, r.now());
    await r.flush();
    expect(r.timers.length).toBe(before);
  });

  it("MemoryDisappearingStore parity: earlier synced read shortens expiry and already-due read purges immediately", async () => {
    const r = await rig();
    const createdAt = r.now();
    const id1 = randomUUID();
    const id2 = randomUUID();
    for (const id of [id1, id2]) {
      await r.messages.insert({
        id,
        clientId: randomUUID(),
        conversationId: r.chatId,
        direction: "incoming",
        kind: "text",
        plaintext: "secret",
        status: "delivered",
        senderDeviceId: "peer-dev",
        senderUserId: randomUUID(),
        serverEnvelopeId: randomUUID(),
        createdAt,
      });
      await r.svc.trackIncoming({ id, conversationId: r.chatId, isGroup: false }, 300, createdAt);
    }

    // id1: displayed locally at +120s, then earlier synced read at +30s shortens expiry; later +200s ignored.
    r.advance(120_000);
    expect(await r.svc.markDisplayed([id1])).toBe(1);
    expect(await r.svc.markDisplayed([id1], createdAt + 200_000)).toBe(0);
    expect(await r.svc.markDisplayed([id1], createdAt + 30_000)).toBe(1);
    expect((await r.store.get(id1))?.displayedAtMs).toBe(createdAt + 30_000);
    expect((await r.store.get(id1))?.expiresAtMs).toBe(createdAt + 330_000);

    // id2: device offline for 10 min; synced read at +10s is already past expiry → purged immediately.
    r.advance(480_000); // now = createdAt + 600s
    const changed = vi.fn();
    r.svc.onChange(changed);
    expect(await r.svc.markDisplayed([id2], createdAt + 10_000)).toBe(1);
    expect(r.messages.messages.has(id2)).toBe(false);
    expect(changed).toHaveBeenCalledWith([r.chatId]);
  });
});
