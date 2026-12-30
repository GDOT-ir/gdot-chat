import { useFocusEffect } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";

import {
  DEFAULT_CONVERSATION_LIST_LIMIT,
  isGroupAnchor,
} from "@/lib/db/conversation-store";
import type { Conversation } from "@/lib/db/types";
import { useAppServices } from "@/lib/services/app-services-context";
import { getListSessionGeneration, useListSessionReset } from "@/lib/chat/list-session";

function sameConversations(a: readonly Conversation[], b: readonly Conversation[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (
      x.id !== y.id ||
      x.peerUserId !== y.peerUserId ||
      x.peerUsername !== y.peerUsername ||
      x.peerDeviceId !== y.peerDeviceId ||
      x.lastMessagePreview !== y.lastMessagePreview ||
      x.lastMessageAt !== y.lastMessageAt ||
      x.unreadCount !== y.unreadCount ||
      (x.peerServerDomain ?? null) !== (y.peerServerDomain ?? null) ||
      Boolean(x.allowIdentifiedDelivery) !== Boolean(y.allowIdentifiedDelivery)
    ) {
      return false;
    }
  }
  return true;
}

export function useConversations(pageSize: number = DEFAULT_CONVERSATION_LIST_LIMIT) {
  const { conversationStore, syncService } = useAppServices();
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const loadingMoreRef = useRef(false);
  const loadedCountRef = useRef(0);

  const fetchPage = useCallback(
    async (limit: number, offset: number): Promise<{ items: Conversation[]; hasMore: boolean }> => {
      if (typeof conversationStore.list === "function") {
        // Request one extra row to determine whether another page exists.
        const page = await conversationStore.list({
          limit: limit + 1,
          offset,
          excludeGroupAnchors: true,
        });
        const items = page.filter((c) => !isGroupAnchor(c));
        return {
          items: items.slice(0, limit),
          hasMore: page.length > limit,
        };
      }
      const all = (await conversationStore.listAll()).filter((c) => !isGroupAnchor(c));
      return {
        items: all.slice(offset, offset + limit),
        hasMore: all.length > offset + limit,
      };
    },
    [conversationStore],
  );

  const reload = useCallback(async () => {
    const generation = getListSessionGeneration();
    try {
      const target = Math.max(pageSize, loadedCountRef.current || pageSize);
      const page = await fetchPage(target, 0);
      if (generation !== getListSessionGeneration()) return;
      loadedCountRef.current = page.items.length;
      setConversations((prev) => (sameConversations(prev, page.items) ? prev : page.items));
      setHasMore((prev) => (prev === page.hasMore ? prev : page.hasMore));
    } catch {
      // Keep the previous list on transient lock/DB errors.
    } finally {
      if (generation === getListSessionGeneration()) setLoading(false);
    }
  }, [fetchPage, pageSize]);

  const loadMore = useCallback(async () => {
    if (loadingMoreRef.current || !hasMore) return;
    loadingMoreRef.current = true;
    setLoadingMore(true);
    try {
      const page = await fetchPage(pageSize, loadedCountRef.current);
      setConversations((prev) => {
        const seen = new Set(prev.map((c) => c.id));
        const next = [...prev];
        for (const item of page.items) {
          if (!seen.has(item.id)) next.push(item);
        }
        loadedCountRef.current = next.length;
        return next;
      });
      setHasMore(page.hasMore);
    } finally {
      loadingMoreRef.current = false;
      setLoadingMore(false);
    }
  }, [fetchPage, hasMore, pageSize]);

  useFocusEffect(
    useCallback(() => {
      void reload();
    }, [reload]),
  );

  // Phase 3 round 1: badges / previews change while this list is open (a read on another own
  // device, a message sent elsewhere) — refresh, coalesced, on message changes.
  useEffect(() => {
    if (!syncService?.onMessagesChanged) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const off = syncService.onMessagesChanged(() => {
      if (timer) return;
      timer = setTimeout(() => {
        timer = null;
        void reload().catch(() => undefined);
      }, 150);
    });
    return () => {
      if (timer) clearTimeout(timer);
      off();
    };
  }, [syncService, reload]);

  useListSessionReset(
    useCallback(() => {
      loadedCountRef.current = 0;
      setConversations([]);
      setHasMore(false);
      setLoading(true);
    }, []),
  );

  return { conversations, loading, loadingMore, hasMore, reload, loadMore };
}
