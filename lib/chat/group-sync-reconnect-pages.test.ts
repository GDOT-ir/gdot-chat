import { randomUUID } from "node:crypto";

import { describe, expect, it, vi } from "vitest";

import type { GroupSummary } from "@/lib/api/groups-api";
import { MemoryGroupStore } from "@/lib/db/group-store";
import { appLockStore } from "@/lib/session/app-lock-store";
import { GROUP_LIST_FULL_SYNC_INTERVAL_MS, GroupListSyncMarkers } from "@/lib/session/group-list-sync-markers";
import { GroupSyncService } from "@/lib/session/group-sync-service";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}

function fixture() {
  const me = randomUUID();
  let now = 1_000;
  const failed = new Set<string>();
  const listMembers = vi.fn(async (groupId: string) => {
    if (failed.has(groupId)) throw new Error("members unavailable");
    return [{
      userId: me,
      username: "fixture-user",
      role: "member" as const,
      joinedAt: "2026-01-01T00:00:00.000Z",
      leftAt: null,
    }];
  });
  const svc = new GroupSyncService({
    groupsApi: {
      listMine: async () => ({ items: [], nextCursor: null }),
      listMembers,
    },
    groupStore: new MemoryGroupStore(),
    senderKeys: {
      distributeOwnKey: async () => undefined,
      rotateOwnSenderKey: async () => undefined,
      shareOwnKeyWithUser: async () => undefined,
      requestCatchUp: async () => undefined,
    },
    localUserId: () => me,
    clock: () => now,
  });
  const markers = svc.listSyncMarkers;
  const group = (): GroupSummary => ({
    id: randomUUID(),
    encryptedMetadataBase64: null,
    createdByUserId: me,
    createdAt: "2026-01-01T00:00:00.000Z",
    lastActivityAt: "2026-01-01T00:00:00.000Z",
    memberCount: 1,
    myRole: "member",
    homeServerDomain: null,
  });
  const saved = (g: GroupSummary) => !markers.needsSync(g, false);
  const reconnect = () => {
    markers.noteConnection(false);
    markers.noteConnection(true);
  };
  return {
    svc, markers, listMembers, failed, group, saved, reconnect,
    due: () => markers.fullSyncDue(now),
    advance: (ms: number) => { now += ms; },
    now: () => now,
    page: (groups: GroupSummary[], nextCursor: string | null = null, after?: string) =>
      svc.syncFromSummaries(groups, {
        skipUnchanged: true,
        page: after === undefined ? { nextCursor } : { nextCursor, after },
      }),
  };
}

function pauseMembers(f: ReturnType<typeof fixture>, id: string) {
  const entered = deferred();
  const release = deferred();
  const original = f.listMembers.getMockImplementation()!;
  let paused = false;
  f.listMembers.mockImplementation(async (groupId) => {
    if (!paused && groupId === id) {
      paused = true;
      entered.resolve();
      await release.promise;
    }
    return original(groupId);
  });
  return { entered: entered.promise, release: release.resolve };
}

describe("FEAT-60 group list synchronization", () => {
  it.each(["reconnect", "invalidateAll", "lock"] as const)(
    "does not restore in-flight markers or complete a full sync after %s",
    async (action) => {
      const f = fixture();
      const first = f.group();
      const second = f.group();
      const pause = pauseMembers(f, second.id);
      const running = f.page([first, second]);
      await pause.entered;
      expect(f.saved(first)).toBe(true);
      try {
        if (action === "reconnect") f.reconnect();
        else if (action === "invalidateAll") f.markers.invalidateAll();
        else appLockStore.lock();
        pause.release();
        await running;

        expect(f.saved(second)).toBe(false);
        if (action === "lock") expect(f.saved(first)).toBe(false);
        expect(f.due()).toBe(true);
        expect(f.markers.needsSync(first, f.due(), true)).toBe(true);
        expect(f.markers.needsSync(second, f.due(), true)).toBe(true);

        f.listMembers.mockClear();
        await f.page([first, second]);
        expect(f.listMembers.mock.calls.map((c) => c[0])).toEqual([first.id, second.id]);
        expect(f.saved(first)).toBe(true);
        expect(f.saved(second)).toBe(true);
        expect(f.due()).toBe(false);
      } finally {
        pause.release();
        if (action === "lock") appLockStore.unlock();
      }
    },
  );

  it("does not complete an empty or already-skipped selective run that raced with a reconnect", () => {
    const f = fixture();
    const start = f.markers.currentGeneration();
    f.reconnect();
    expect(f.markers.currentGeneration()).not.toBe(start);
    f.markers.noteFullSync(f.now(), true, start);
    expect(f.due()).toBe(true);
    f.markers.noteFullSync(f.now(), true, f.markers.currentGeneration());
    expect(f.due()).toBe(false);
  });

  it("invalidates older markers starting a new full sync after a reconnect", async () => {
    const f = fixture();
    const a = f.group();
    const b = f.group();
    await f.page([a, b]);
    f.listMembers.mockClear();
    await f.page([a, b]);
    expect(f.listMembers).not.toHaveBeenCalled();

    const cursor = randomUUID();
    f.reconnect();
    await f.page([a], cursor);
    expect(f.due()).toBe(true);

    // A later page must still verify a group whose marker predates the reconnect.
    f.listMembers.mockClear();
    await f.page([b], null, cursor);
    expect(f.listMembers.mock.calls.map((c) => c[0])).toEqual([b.id]);
    expect(f.due()).toBe(false);
  });

  it("does not mark a partial first or middle page complete, and completes on the final page", async () => {
    const f = fixture();
    const [a, b, c] = [f.group(), f.group(), f.group()];
    const c1 = randomUUID();
    const c2 = randomUUID();

    await f.page([a], c1);
    expect(f.saved(a)).toBe(true);
    expect(f.due()).toBe(true);

    await f.page([b], c2, c1);
    expect(f.due()).toBe(true);

    await f.page([c], null, c2);
    expect(f.due()).toBe(false);

    f.listMembers.mockClear();
    await f.page([a], c1);
    await f.page([b], c2, c1);
    await f.page([c], null, c2);
    expect(f.listMembers).not.toHaveBeenCalled();
  });

  it("reuses groups already verified in the current cycle while later pages remain pending", async () => {
    const f = fixture();
    const a = f.group();
    const b = f.group();
    const cursor = randomUUID();
    await f.page([a], cursor);
    f.listMembers.mockClear();

    await f.page([a], cursor);
    expect(f.listMembers).not.toHaveBeenCalled();
    expect(f.due()).toBe(true);

    const changed = { ...a, memberCount: a.memberCount + 1 };
    await f.page([changed], cursor);
    expect(f.listMembers.mock.calls.map((c) => c[0])).toEqual([a.id]);

    f.advance(GROUP_LIST_FULL_SYNC_INTERVAL_MS);
    f.listMembers.mockClear();
    await f.page([changed], cursor);
    await f.page([b], null, cursor);
    expect(f.listMembers.mock.calls.map((c) => c[0])).toEqual([a.id, b.id]);
    expect(f.due()).toBe(false);
  });

  it("does not let the final page complete a sequence interrupted by a reconnect", async () => {
    const f = fixture();
    const a = f.group();
    const b = f.group();
    const cursor = randomUUID();
    await f.page([a], cursor);
    f.reconnect();
    await f.page([b], null, cursor);
    expect(f.due()).toBe(true);

    f.listMembers.mockClear();
    await f.page([a], cursor);
    expect(f.listMembers.mock.calls.map((c) => c[0])).toEqual([a.id]);
    await f.page([b], null, cursor);
    expect(f.due()).toBe(false);
  });

  it("does not mark complete when an earlier page failed, and retries the failed group", async () => {
    const f = fixture();
    const a = f.group();
    const b = f.group();
    const cursor = randomUUID();
    await f.page([a, b]);
    expect(f.saved(a)).toBe(true);

    f.markers.invalidateAll();
    f.failed.add(a.id);
    await f.page([a], cursor);
    expect(f.saved(a)).toBe(false);
    await f.page([b], null, cursor);
    expect(f.due()).toBe(true);

    f.failed.delete(a.id);
    f.listMembers.mockClear();
    await f.page([a], cursor);
    await f.page([b], null, cursor);
    expect(f.listMembers.mock.calls.map((c) => c[0])).toContain(a.id);
    expect(f.saved(a)).toBe(true);
    expect(f.due()).toBe(false);
  });

  it("ignores a final page whose preceding pages are unknown or belong to a different sequence", async () => {
    const f = fixture();
    const a = f.group();
    await f.page([a], null, randomUUID());
    expect(f.due()).toBe(true);

    const oldCursor = randomUUID();
    await f.page([a], oldCursor);
    await f.page([a], randomUUID());
    await f.page([], null, oldCursor);
    expect(f.due()).toBe(true);
  });

  it("does not let an older overlapping run overwrite a newer partial first page", async () => {
    const f = fixture();
    const a = f.group();
    const b = f.group();
    const pause = pauseMembers(f, a.id);
    const older = f.page([a]);
    await pause.entered;
    await f.page([b], randomUUID());
    pause.release();
    await older;
    expect(f.due()).toBe(true);
  });

  it("clears markers and pagination progress when the app locks", async () => {
    const f = fixture();
    const a = f.group();
    const b = f.group();
    const cursor = randomUUID();
    await f.page([a], cursor);
    try {
      appLockStore.lock();
      expect(f.saved(a)).toBe(false);
      expect(f.due()).toBe(true);
      await f.page([b], null, cursor);
      expect(f.due()).toBe(true);
      expect(new GroupListSyncMarkers().needsSync(a, false)).toBe(true);
    } finally {
      appLockStore.unlock();
    }
  });
});
