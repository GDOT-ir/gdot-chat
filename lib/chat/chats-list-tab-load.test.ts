/**
 * Chats list tab load (1B / 2A / 3A): local-first group rows from a fresh SQLCipher-schema
 * SQLite DB, and the per-group sync skip decision. Fresh database and ids per test.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { GroupSummary } from "@/lib/api/groups-api";
import {
  buildLocalChatGroups,
  loadLocalChatGroups,
  overlayServerActivity,
  readLocalGroupsShared,
  sameGroupSummaries,
} from "@/lib/chat/local-chat-groups";
import { ConversationStore } from "@/lib/db/conversation-store";
import { EnvelopeQuarantineStore } from "@/lib/db/envelope-quarantine-store";
import { GroupStore } from "@/lib/db/group-store";
import { MigrationRunner } from "@/lib/db/migration-runner";
import {
  GroupListSyncMarkers,
  groupSummarySyncKey,
} from "@/lib/session/group-list-sync-markers";
import { GroupSyncService } from "@/lib/session/group-sync-service";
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

async function freshDb(): Promise<SqliteCliDatabase> {
  const db = new SqliteCliDatabase();
  open.push(db);
  await new MigrationRunner().runMigrations(db, {});
  return db;
}

const ME = randomUUID();

async function addGroup(
  store: GroupStore,
  opts: { invite?: "accepted" | "pending"; left?: boolean; at: number; title?: string },
): Promise<string> {
  const id = randomUUID();
  await store.upsertGroup({
    id,
    encryptedMetadata: null,
    createdByUserId: randomUUID(),
    createdAt: opts.at,
    myRole: "member",
    lastMessagePreview: "",
    lastMessageAt: opts.at,
    unreadCount: 0,
    inviteState: opts.invite ?? "accepted",
    title: opts.title ?? null,
  });
  await store.upsertMember({
    groupId: id,
    userId: ME,
    username: "me",
    role: "member",
    joinedAt: opts.at,
    leftAt: opts.left ? opts.at + 1 : null,
  });
  return id;
}

describe.skipIf(!hasSqlite)("local-first Chats group rows (SQLite)", () => {
  for (const count of [0, 1, 5]) {
    it(`lists ${count} accepted local groups, newest first, with ${count} conversations`, async () => {
      const db = await freshDb();
      const groups = new GroupStore(db);
      const conversations = new ConversationStore(db);
      const ids: string[] = [];
      for (let i = 0; i < count; i++) {
        ids.push(await addGroup(groups, { at: 1_000 + i * 10 }));
        await conversations.upsert({
          id: randomUUID(),
          peerUserId: randomUUID(),
          peerUsername: `peer_${i}_${randomUUID().slice(0, 6)}`,
          peerDeviceId: randomUUID(),
          lastMessagePreview: "p",
          lastMessageAt: 2_000 + i,
          unreadCount: 0,
        });
      }
      const view = await loadLocalChatGroups({ groupStore: groups, localUserId: async () => ME });
      expect(view.visible.map((g) => g.id)).toEqual([...ids].reverse());
      const dms = await conversations.list({ excludeGroupAnchors: true });
      expect(dms.filter((c) => !c.id.startsWith("group:"))).toHaveLength(count);
    });
  }

  it("never lists pending invites or left groups as normal rows", async () => {
    const db = await freshDb();
    const groups = new GroupStore(db);
    const accepted = await addGroup(groups, { at: 100, title: "Accepted" });
    const pending = await addGroup(groups, { at: 200, invite: "pending", title: "Invite" });
    const left = await addGroup(groups, { at: 300, left: true, title: "Left" });
    const view = await loadLocalChatGroups({ groupStore: groups, localUserId: async () => ME });
    expect(view.visible.map((g) => g.id)).toEqual([accepted]);
    expect(view.pending.map((g) => g.id)).toEqual([pending]);
    expect(view.pendingIds.has(pending)).toBe(true);
    expect(view.visible.some((g) => g.id === left)).toBe(false);
    // Titles stay available for the request area.
    expect(view.titles[pending]).toBe("Invite");
  });

  it("a server summary for a pending invite cannot turn it into a normal row", async () => {
    const db = await freshDb();
    const groups = new GroupStore(db);
    const pending = await addGroup(groups, { at: 200, invite: "pending" });
    const view = await loadLocalChatGroups({ groupStore: groups, localUserId: async () => ME });
    const server: GroupSummary[] = [
      {
        id: pending,
        encryptedMetadataBase64: null,
        createdByUserId: randomUUID(),
        createdAt: new Date(200).toISOString(),
        lastActivityAt: new Date(900).toISOString(),
        memberCount: 3,
        myRole: "member",
      },
      {
        id: randomUUID(), // only on the server, local invite state unknown yet
        encryptedMetadataBase64: null,
        createdByUserId: randomUUID(),
        createdAt: new Date(300).toISOString(),
        lastActivityAt: new Date(300).toISOString(),
        memberCount: 2,
        myRole: "member",
      },
    ];
    expect(overlayServerActivity(view.visible, server)).toEqual([]);
  });

  it("shares one local_groups read between concurrent callers", async () => {
    const db = await freshDb();
    const groups = new GroupStore(db);
    await addGroup(groups, { at: 10 });
    const spy = vi.spyOn(groups, "listGroups");
    const [a, b] = await Promise.all([readLocalGroupsShared(groups), readLocalGroupsShared(groups)]);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(a).toEqual(b);
    await readLocalGroupsShared(groups);
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it("detects unchanged summaries", () => {
    const g: GroupSummary = {
      id: "g",
      encryptedMetadataBase64: null,
      createdByUserId: "c",
      createdAt: "a",
      lastActivityAt: "b",
      memberCount: 1,
      myRole: "member",
    };
    expect(sameGroupSummaries([g], [{ ...g }])).toBe(true);
    expect(sameGroupSummaries([g], [{ ...g, lastActivityAt: "c" }])).toBe(false);
    expect(buildLocalChatGroups([], new Set()).visible).toEqual([]);
  });
});

describe.skipIf(!hasSqlite)("message requests metadata-only read (SQLite)", () => {
  it("returns request metadata without ciphertext", async () => {
    const db = await freshDb();
    const store = new EnvelopeQuarantineStore(db);
    for (let i = 0; i < 3; i++) {
      await store.upsertPending({
        serverEnvelopeId: randomUUID(),
        senderDeviceId: randomUUID(),
        senderUserId: randomUUID(),
        senderUsername: `sender_${i}`,
        kind: "message_request",
        messageType: 3,
        ciphertext: new Uint8Array([1, 2, 3, 4, i]),
        errorClass: "request",
        errorName: "MessageRequest",
        createdAt: 100 + i,
      });
    }
    const meta = await store.listPendingMessageRequestMetadata();
    expect(meta).toHaveLength(3);
    for (const m of meta) expect("ciphertext" in m).toBe(false);
    const full = await store.listPendingMessageRequests();
    expect(full.every((f) => f.ciphertext.length === 5)).toBe(true);
  });
});

function summary(id: string, over: Partial<GroupSummary> = {}): GroupSummary {
  return {
    id,
    encryptedMetadataBase64: null,
    createdByUserId: "creator",
    createdAt: "2026-01-01T00:00:00.000Z",
    lastActivityAt: "2026-01-01T00:00:00.000Z",
    memberCount: 3,
    myRole: "member",
    homeServerDomain: null,
    ...over,
  };
}

describe("group list sync markers (2A)", () => {
  it("skips unchanged summaries, syncs changed and new groups", () => {
    const m = new GroupListSyncMarkers(1_000);
    const a = summary(randomUUID());
    const b = summary(randomUUID());
    expect(m.fullSyncDue(0)).toBe(true);
    m.recordSynced(a);
    m.recordSynced(b);
    m.noteFullSync(0, true);
    expect(m.fullSyncDue(500)).toBe(false);
    expect(m.needsSync(a, false)).toBe(false);
    expect(m.needsSync({ ...a, memberCount: 4 }, false)).toBe(true);
    expect(m.needsSync({ ...a, myRole: "admin" }, false)).toBe(true);
    expect(m.needsSync({ ...a, lastActivityAt: "2026-01-02T00:00:00.000Z" }, false)).toBe(true);
    expect(m.needsSync(summary(randomUUID()), false)).toBe(true);
    expect(groupSummarySyncKey(a)).toBe(groupSummarySyncKey({ ...a }));
  });

  it("forces a full sync on reconnect, after the interval, and after clear (lock)", () => {
    const m = new GroupListSyncMarkers(1_000);
    const a = summary(randomUUID());
    m.recordSynced(a);
    m.noteFullSync(0, true);
    m.noteConnection(true);
    expect(m.fullSyncDue(10)).toBe(false);
    m.noteConnection(false);
    m.noteConnection(true);
    expect(m.fullSyncDue(10)).toBe(true);
    m.noteFullSync(10, true);
    expect(m.fullSyncDue(20)).toBe(false);
    expect(m.fullSyncDue(1_010)).toBe(true);
    m.noteFullSync(1_010, true);
    m.invalidateGroup(a.id);
    expect(m.needsSync(a, false)).toBe(true);
    m.recordSynced(a);
    m.clear();
    expect(m.needsSync(a, m.fullSyncDue(1_020))).toBe(true);
  });
});

describe("GroupSyncService.syncFromSummaries skipUnchanged", () => {
  function makeService() {
    const me = randomUUID();
    const listMembers = vi.fn(async () => [
      { userId: me, username: "me", role: "member", joinedAt: "2026-01-01T00:00:00.000Z", leftAt: null },
    ]);
    const groups = new Map<string, unknown>();
    const store = {
      getGroup: async (id: string) => groups.get(id) ?? null,
      listGroups: async () => [...groups.values()],
      upsertGroup: async (g: { id: string }) => {
        groups.set(g.id, g);
      },
      listMembers: async () => [],
      upsertMember: async () => undefined,
      markMemberLeft: async () => undefined,
    };
    let now = 0;
    const svc = new GroupSyncService({
      groupsApi: { listMine: async () => ({ items: [], nextCursor: null }), listMembers },
      groupStore: store as never,
      senderKeys: {
        distributeOwnKey: async () => undefined,
        rotateOwnSenderKey: async () => undefined,
        shareOwnKeyWithUser: async () => undefined,
        requestCatchUp: async () => undefined,
      },
      localUserId: () => me,
      clock: () => now,
    });
    return { svc, listMembers, setNow: (n: number) => (now = n) };
  }

  it("syncs on first refresh, skips unchanged later, resyncs changed / new / events / reconnect / fallback", async () => {
    const { svc, listMembers, setNow } = makeService();
    const a = summary(randomUUID());
    const b = summary(randomUUID());
    await svc.syncFromSummaries([a, b], { skipUnchanged: true });
    expect(listMembers).toHaveBeenCalledTimes(2);

    listMembers.mockClear();
    await svc.syncFromSummaries([a, b], { skipUnchanged: true });
    expect(listMembers).toHaveBeenCalledTimes(0);

    const a2 = { ...a, memberCount: 4 };
    await svc.syncFromSummaries([a2, b], { skipUnchanged: true });
    expect(listMembers.mock.calls.map((c) => (c as unknown[])[0])).toEqual([a.id]);

    listMembers.mockClear();
    const c = summary(randomUUID());
    await svc.syncFromSummaries([a2, b, c], { skipUnchanged: true });
    expect(listMembers.mock.calls.map((x) => (x as unknown[])[0])).toEqual([c.id]);

    listMembers.mockClear();
    await svc.handleMembershipEvent({ groupId: b.id, change: "added" });
    expect(listMembers).toHaveBeenCalledTimes(1);
    listMembers.mockClear();
    await svc.syncFromSummaries([a2, b, c], { skipUnchanged: true });
    expect(listMembers.mock.calls.map((x) => (x as unknown[])[0])).toEqual([b.id]);

    listMembers.mockClear();
    svc.listSyncMarkers.noteConnection(false);
    svc.listSyncMarkers.noteConnection(true);
    await svc.syncFromSummaries([a2, b, c], { skipUnchanged: true });
    expect(listMembers).toHaveBeenCalledTimes(3);

    listMembers.mockClear();
    setNow(6 * 60_000);
    await svc.syncFromSummaries([a2, b, c], { skipUnchanged: true });
    expect(listMembers).toHaveBeenCalledTimes(3);

    // Without skipUnchanged (syncAll path) every group syncs.
    listMembers.mockClear();
    await svc.syncFromSummaries([a2, b, c]);
    expect(listMembers).toHaveBeenCalledTimes(3);
  });
});
