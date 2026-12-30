import { useFocusEffect } from "expo-router";
import { useCallback, useEffect, useRef, useLayoutEffect, useState } from "react";
import { onGroupStateChanged } from "@/lib/chat/group-state-bus";
import { onGroupInvitesChanged } from "@/lib/chat/group-invite-bus";
import {
  loadLocalChatGroups,
  overlayServerActivity,
  sameGroupSummaries,
  sameStringRecord,
} from "@/lib/chat/local-chat-groups";
import { getListSessionGeneration, isListSessionLocked, useListSessionReset } from "@/lib/chat/list-session";

import {
  DEFAULT_GROUP_LIST_PAGE_SIZE,
  type GroupSummary,
} from "@/lib/api/groups-api";
import { useAppServices } from "@/lib/services/app-services-context";

function mergeGroupsById(
  existing: GroupSummary[],
  incoming: GroupSummary[],
): GroupSummary[] {
  if (incoming.length === 0) return existing;
  const map = new Map<string, GroupSummary>();
  for (const g of existing) map.set(g.id, g);
  for (const g of incoming) map.set(g.id, g);
  return [...map.values()].sort((a, b) => {
    const bt = Date.parse(b.lastActivityAt || b.createdAt);
    const at = Date.parse(a.lastActivityAt || a.createdAt);
    return bt - at;
  });
}

export function useGroups() {
  const { groupsApi, groupStore, groupSyncService, identityStore } = useAppServices();
  const [groups, setGroups] = useState<GroupSummary[]>([]);
  const [groupTitles, setGroupTitles] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  /** True once local groups or the server list loaded successfully at least once this session. */
  const [loadedOnce, setLoadedOnce] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(true);
  const nextCursorRef = useRef<string | null>(null);
  const loadingMoreRef = useRef(false);
  const groupsRef = useRef(groups);
  const serverGroupsRef = useRef<GroupSummary[]>([]);
  const mountedRef = useRef(true);
  useLayoutEffect(() => {
    groupsRef.current = groups;
  }, [groups]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const localUserId = useCallback(async () => {
    const id = await identityStore?.getLocalIdentity?.();
    return id?.userId ?? null;
  }, [identityStore]);

  const applyGroups = useCallback((next: GroupSummary[]) => {
    setGroups((prev) => (sameGroupSummaries(prev, next) ? prev : next));
  }, []);

  /** Local-first rows from SQLCipher (accepted, not left). Returns the visible ids. */
  const hasLocalStore = typeof groupStore?.listGroups === "function";

  const loadLocal = useCallback(async (generation: number): Promise<boolean> => {
    if (isListSessionLocked() || !hasLocalStore) return false;
    try {
      const local = await loadLocalChatGroups({ groupStore, localUserId });
      if (!mountedRef.current || generation !== getListSessionGeneration() || isListSessionLocked()) {
        return false;
      }
      const titles = local.titles;
      setGroupTitles((prev) => (sameStringRecord(prev, titles) ? prev : titles));
      const next = overlayServerActivity(local.visible, serverGroupsRef.current);
      applyGroups(next);
      setLoadedOnce(true);
      setLoading(false);
      return true;
    } catch {
      return false;
    }
  }, [groupStore, localUserId, applyGroups, hasLocalStore]);

  // Titles + local rows: coalesced (~150 ms) on group state / invite changes.
  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const initial = setTimeout(() => {
      void loadLocal(getListSessionGeneration());
    }, 0);
    const schedule = () => {
      if (timer) return;
      timer = setTimeout(() => {
        timer = null;
        if (alive) void loadLocal(getListSessionGeneration());
      }, 150);
    };
    const unsubState = onGroupStateChanged(schedule);
    const unsubInvites = onGroupInvitesChanged(schedule);
    return () => {
      alive = false;
      clearTimeout(initial);
      if (timer) clearTimeout(timer);
      unsubState();
      unsubInvites();
    };
  }, [loadLocal]);

  const refresh = useCallback(async () => {
    const generation = getListSessionGeneration();
    const current = () =>
      mountedRef.current && generation === getListSessionGeneration() && !isListSessionLocked();
    // Local rows first: the list never waits for /groups once SQLCipher has answered.
    await loadLocal(generation);
    if (!current()) return;
    setError(null);
    try {
      const page = await groupsApi.listMine({
        limit: DEFAULT_GROUP_LIST_PAGE_SIZE,
      });
      if (!current()) return;
      serverGroupsRef.current = page.items;
      nextCursorRef.current = page.nextCursor;
      setHasMore((prev) => ((page.nextCursor != null) === prev ? prev : page.nextCursor != null));
      // BUG-01: copy server membership into SQLCipher; 2A skips groups whose summary is unchanged.
      if (groupSyncService?.syncFromSummaries) {
        await groupSyncService
          .syncFromSummaries(page.items, {
            skipUnchanged: true,
            page: { nextCursor: page.nextCursor },
          })
          .catch(() => undefined);
      }
      if (!current()) return;
      const ok = await loadLocal(generation);
      if (!ok && current() && !hasLocalStore) {
        // No local store available: fall back to the server list.
        applyGroups(page.items);
        setLoadedOnce(true);
      }
      if (current()) setLoadedOnce(true);
    } catch (e) {
      // Background refresh failure: keep the current list, retry on the next focus.
      if (current()) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (current()) setLoading(false);
    }
  }, [groupsApi, groupSyncService, loadLocal, applyGroups, hasLocalStore]);

  const loadMore = useCallback(async () => {
    if (loadingMoreRef.current || !nextCursorRef.current) return;
    const requestedCursor = nextCursorRef.current;
    const generation = getListSessionGeneration();
    loadingMoreRef.current = true;
    setLoadingMore(true);
    try {
      const page = await groupsApi.listMine({
        limit: DEFAULT_GROUP_LIST_PAGE_SIZE,
        after: requestedCursor,
      });
      if (!mountedRef.current || generation !== getListSessionGeneration() || isListSessionLocked()) return;
      serverGroupsRef.current = mergeGroupsById(serverGroupsRef.current, page.items);
      nextCursorRef.current = page.nextCursor;
      setHasMore(page.nextCursor != null);
      if (groupSyncService?.syncFromSummaries) {
        await groupSyncService
          .syncFromSummaries(page.items, {
            skipUnchanged: true,
            page: { nextCursor: page.nextCursor, after: requestedCursor },
          })
          .catch(() => undefined);
      }
      if (!mountedRef.current || generation !== getListSessionGeneration() || isListSessionLocked()) return;
      const ok = await loadLocal(generation);
      if (!ok && !hasLocalStore && mountedRef.current && !isListSessionLocked()) {
        setGroups((prev) => mergeGroupsById(prev, page.items));
      }
    } catch (e) {
      if (mountedRef.current) setError(e instanceof Error ? e.message : String(e));
    } finally {
      loadingMoreRef.current = false;
      setLoadingMore(false);
    }
  }, [groupsApi, groupSyncService, loadLocal, hasLocalStore]);

  /** Merge a live SignalR / create update into the in-memory list. */
  const upsertGroup = useCallback((group: GroupSummary) => {
    setGroups((prev) => mergeGroupsById(prev, [group]));
  }, []);

  useFocusEffect(
    useCallback(() => {
      void refresh();
    }, [refresh]),
  );

  useListSessionReset(
    useCallback(() => {
      serverGroupsRef.current = [];
      nextCursorRef.current = null;
      setGroups([]);
      setGroupTitles({});
      setLoadedOnce(false);
      setLoading(true);
      setError(null);
    }, []),
  );

  return {
    groups,
    groupTitles,
    loading,
    loadedOnce,
    loadingMore,
    hasMore,
    error,
    refresh,
    loadMore,
    upsertGroup,
  };
}
