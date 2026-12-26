import { useFocusEffect } from "@react-navigation/native";
import { useCallback, useEffect, useRef, useLayoutEffect, useState } from "react";
import { onGroupStateChanged } from "@/lib/chat/group-state-bus";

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
  const { groupsApi, groupStore, groupSyncService } = useAppServices();
  const [groups, setGroups] = useState<GroupSummary[]>([]);
  const [groupTitles, setGroupTitles] = useState<Record<string, string>>({});

  const refreshLocalTitles = useCallback(async () => {
    try {
      const local = await (typeof groupStore?.listGroups === "function" ? groupStore.listGroups() : Promise.resolve([]));
      const map: Record<string, string> = {};
      for (const g of local) {
        if (g.title) map[g.id] = g.title;
      }
      setGroupTitles(map);
    } catch {
      // ignore
    }
  }, [groupStore]);

  useEffect(() => {
    let alive = true;
    const load = () => {
      void (typeof groupStore?.listGroups === "function" ? groupStore.listGroups() : Promise.resolve([])).then((local) => {
        if (!alive) return;
        const map: Record<string, string> = {};
        for (const g of local) {
          if (g.title) map[g.id] = g.title;
        }
        setGroupTitles(map);
      }).catch(() => undefined);
    };
    load();
    const unsub = onGroupStateChanged(load);
    return () => {
      alive = false;
      unsub();
    };
  }, [groupStore]);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(true);
  const nextCursorRef = useRef<string | null>(null);
  const loadingMoreRef = useRef(false);
  const groupsRef = useRef(groups);
  useLayoutEffect(() => {
    groupsRef.current = groups;
  }, [groups]);

  const refresh = useCallback(async () => {
    if (groupsRef.current.length === 0) setLoading(true);
    setError(null);
    try {
      const page = await groupsApi.listMine({
        limit: DEFAULT_GROUP_LIST_PAGE_SIZE,
      });
      setGroups(page.items);
      void refreshLocalTitles();
      // BUG-01: copy server membership into SQLCipher for every listed group.
      void groupSyncService?.syncFromSummaries(page.items).catch(() => undefined);
      nextCursorRef.current = page.nextCursor;
      setHasMore(page.nextCursor != null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [groupsApi, groupSyncService, refreshLocalTitles]);

  const loadMore = useCallback(async () => {
    if (loadingMoreRef.current || !nextCursorRef.current) return;
    loadingMoreRef.current = true;
    setLoadingMore(true);
    try {
      const page = await groupsApi.listMine({
        limit: DEFAULT_GROUP_LIST_PAGE_SIZE,
        after: nextCursorRef.current,
      });
      setGroups((prev) => mergeGroupsById(prev, page.items));
      void groupSyncService?.syncFromSummaries(page.items).catch(() => undefined);
      nextCursorRef.current = page.nextCursor;
      setHasMore(page.nextCursor != null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      loadingMoreRef.current = false;
      setLoadingMore(false);
    }
  }, [groupsApi, groupSyncService]);

  /** Merge a live SignalR / create update into the in-memory list. */
  const upsertGroup = useCallback((group: GroupSummary) => {
    setGroups((prev) => mergeGroupsById(prev, [group]));
  }, []);

  useFocusEffect(
    useCallback(() => {
      void refresh();
    }, [refresh]),
  );

  return {
    groups,
    groupTitles,
    loading,
    loadingMore,
    hasMore,
    error,
    refresh,
    loadMore,
    upsertGroup,
  };
}
