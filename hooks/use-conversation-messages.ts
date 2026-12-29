import { useFocusEffect } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useLayoutEffect, useState } from "react";
import { AppState, Dimensions, PixelRatio } from "react-native";

import {
  appendOlderMessages,
  mergeMessagesById,
} from "@/lib/chat/merge-messages";
import { loadAttachmentsFor } from "@/lib/chat/load-attachments";
import { messagePageSize } from "@/lib/chat/message-page-size";
import type { LocalAttachment, LocalMessage } from "@/lib/db/types";
import { useAppLock } from "@/lib/providers/app-lock-provider";
import { useAppServices } from "@/lib/services/app-services-context";

/**
 * Safety-net re-read of the open chat. Live updates come from the SyncService message-change
 * events (send, receive, receipts, attachments, deletes); this only catches anything that slipped
 * past them, so it can be rare.
 */
export const MESSAGE_REFRESH_FALLBACK_MS = 30_000;
/** Burst of change events (a pulled batch, send + status updates) → one reload. */
export const MESSAGE_CHANGE_COALESCE_MS = 50;

function resolvePageSize(): number {
  const { height } = Dimensions.get("window");
  const fontScale = PixelRatio.getFontScale();
  return messagePageSize(height, fontScale);
}

/**
 * Loads messages for a conversation from SQLCipher (paginated, newest-first).
 * Inbound sync is handled by SyncService (poll + SignalR); this hook only reads. It reloads when
 * SyncService reports a change for this chat (coalesced), plus a rare fallback timer.
 * Unchanged rows keep their object identity, so a reload that found nothing new renders nothing.
 * Clears in-memory plaintext when the app locks (lockEpoch).
 */
export function useConversationMessages(conversationId: string | undefined) {
  const { messageStore, attachmentStore, mediaVault, disappearing, syncService, messageNotificationCoordinator } = useAppServices();
  const { dbReady, lockEpoch } = useAppLock();
  const [messages, setMessages] = useState<LocalMessage[]>([]);
  const [attachments, setAttachments] = useState<
    Record<string, LocalAttachment>
  >({});
  const [loading, setLoading] = useState(true);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [hasMore, setHasMore] = useState(true);
  const pageSize = useMemo(() => resolvePageSize(), []);
  const messagesRef = useRef(messages);
  const attachmentsRef = useRef(attachments);
  const loadingOlderRef = useRef(false);
  const disappearRevision = useRef(0);
  const hasMoreRef = useRef(hasMore);
  useLayoutEffect(() => {
    messagesRef.current = messages;
    attachmentsRef.current = attachments;
    hasMoreRef.current = hasMore;
  }, [messages, attachments, hasMore]);

  const loadLatest = useCallback(async () => {
    if (!conversationId || !dbReady) {
      setMessages([]);
      setAttachments({});
      setHasMore(true);
      setLoading(false);
      return;
    }
    try {
      const latest = await messageStore.listByConversation(
        conversationId,
        pageSize,
      );
      const firstLoad = messagesRef.current.length === 0;
      const merged = firstLoad
        ? latest.length === 0
          ? messagesRef.current
          : latest
        : mergeMessagesById(latest, messagesRef.current, {
            // Rows inside the fresh page's window that are gone from the DB were deleted.
            pruneNewerThan:
              latest.length < pageSize ? -Infinity : (latest[0]?.createdAt ?? Infinity),
          });
      // Load attachment metadata first so both are published in the same React render.
      const startDisappearRevision = disappearRevision.current;
      const startingMessages = messagesRef.current;
      const startingAttachments = attachmentsRef.current;
      let att = startingAttachments;
      let attachmentFailure: { error: unknown } | null = null;
      try {
        att = await loadAttachmentsFor(
          merged,
          attachmentStore,
          startingAttachments,
          mediaVault,
        );
      } catch (error) {
        attachmentFailure = { error };
      }
      if (startDisappearRevision !== disappearRevision.current) {
        reloadAgain.current = true;
      } else {
        // Include any older page published while this page's attachments were loading.
        let next = merged;
        if (messagesRef.current !== startingMessages) {
          const ids = new Set(merged.map((m) => m.id));
          const older = messagesRef.current.filter(
            (m) => !ids.has(m.id) && (!merged[0] || m.createdAt <= merged[0].createdAt),
          );
          next = appendOlderMessages(merged, older);
        }
        if (!attachmentFailure && att !== startingAttachments) {
          const combined =
            attachmentsRef.current === startingAttachments
              ? att
              : { ...attachmentsRef.current, ...att };
          attachmentsRef.current = combined;
          setAttachments(combined);
        }
        if (next !== messagesRef.current) {
          messagesRef.current = next;
          setMessages(next);
        }
        if (firstLoad) {
          setHasMore(latest.length >= pageSize);
        }
      }
      if (attachmentFailure) throw attachmentFailure.error;
    } finally {
      setLoading(false);
    }
  }, [conversationId, messageStore, attachmentStore, mediaVault, dbReady, pageSize]);

  // One reload at a time; a request while one runs queues exactly one more (never a stale overwrite).
  const reloadInFlight = useRef<Promise<void> | null>(null);
  const reloadAgain = useRef(false);
  const reload = useCallback(async (): Promise<void> => {
    if (reloadInFlight.current) {
      reloadAgain.current = true;
      return reloadInFlight.current;
    }
    const run = (async () => {
      try {
        do {
          reloadAgain.current = false;
          await loadLatest();
        } while (reloadAgain.current);
      } finally {
        reloadInFlight.current = null;
      }
    })();
    reloadInFlight.current = run;
    return run;
  }, [loadLatest]);

  // Live updates: SyncService message-change events for this chat (or "unknown chat") → reload.
  const coalesceTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const focusedRef = useRef(false);
  useEffect(() => {
    if (!conversationId || !dbReady || !syncService?.onMessagesChanged) return;
    const unsubscribe = syncService.onMessagesChanged((ids) => {
      if (ids && !ids.includes(conversationId)) return;
      if (!focusedRef.current || coalesceTimer.current) return;
      coalesceTimer.current = setTimeout(() => {
        coalesceTimer.current = null;
        void reload().catch(() => undefined);
      }, MESSAGE_CHANGE_COALESCE_MS);
    });
    return () => {
      unsubscribe();
      if (coalesceTimer.current) {
        clearTimeout(coalesceTimer.current);
        coalesceTimer.current = null;
      }
    };
  }, [conversationId, dbReady, syncService, reload]);

  const loadOlder = useCallback(async () => {
    if (!conversationId || !dbReady) return;
    if (loadingOlderRef.current || !hasMoreRef.current) return;
    const current = messagesRef.current;
    if (current.length === 0) return;
    const oldest = current[0];
    if (!oldest) return;

    loadingOlderRef.current = true;
    setLoadingOlder(true);
    try {
      const older = await messageStore.listByConversation(
        conversationId,
        pageSize,
        oldest.createdAt,
      );
      if (older.length === 0) {
        setHasMore(false);
        return;
      }
      if (older.length < pageSize) setHasMore(false);
      const startingAttachments = attachmentsRef.current;
      let att = startingAttachments;
      let attachmentFailure: { error: unknown } | null = null;
      try {
        att = await loadAttachmentsFor(
          older,
          attachmentStore,
          startingAttachments,
          mediaVault,
        );
      } catch (error) {
        attachmentFailure = { error };
      }
      if (!attachmentFailure && att !== startingAttachments) {
        const combined =
          attachmentsRef.current === startingAttachments
            ? att
            : {
                ...att,
                ...attachmentsRef.current,
              };
        if (combined !== att) {
          for (const id of Object.keys(att)) {
            if (att[id] !== startingAttachments[id]) combined[id] = att[id]!;
          }
        }
        attachmentsRef.current = combined;
        setAttachments(combined);
      }
      const next = appendOlderMessages(messagesRef.current, older);
      if (next !== messagesRef.current) {
        messagesRef.current = next;
        setMessages(next);
      }
      if (attachmentFailure) throw attachmentFailure.error;
    } finally {
      loadingOlderRef.current = false;
      setLoadingOlder(false);
    }
  }, [conversationId, dbReady, messageStore, pageSize, attachmentStore, mediaVault]);

  useFocusEffect(
    useCallback(() => {
      if (!dbReady) {
        setMessages([]);
        setAttachments({});
        setHasMore(true);
        setLoading(false);
        return;
      }
      setLoading(true);
      focusedRef.current = true;
      void reload().catch(() => undefined);
      const timer = setInterval(() => {
        void reload().catch(() => undefined);
      }, MESSAGE_REFRESH_FALLBACK_MS);
      return () => {
        focusedRef.current = false;
        clearInterval(timer);
        // Drop native media keys when leaving the chat screen.
        void mediaVault.clearOnLock();
      };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- lockEpoch restarts the refresh timer after an unlock
    }, [reload, dbReady, lockEpoch, mediaVault]),
  );

  // Round 6: when messages of this chat disappear, drop them from the list (a plain reload merges
  // with what is in memory and would keep them).
  useEffect(() => {
    if (!disappearing || !conversationId) return;
    return disappearing.onChange((ids) => {
      if (!ids.includes(conversationId)) return;
      void (async () => {
        try {
          const keep = Math.max(messagesRef.current.length, pageSize);
          const rows = await messageStore.listByConversation(conversationId, keep);
          const fresh = mergeMessagesById(rows, messagesRef.current, { pruneNewerThan: -Infinity });
          disappearRevision.current += 1;
          messagesRef.current = fresh;
          setMessages(fresh);
          const alive = new Set(fresh.map((m) => m.attachmentId).filter(Boolean));
          const kept = Object.fromEntries(
            Object.entries(attachmentsRef.current).filter(([id]) => alive.has(id)),
          );
          attachmentsRef.current = kept;
          setAttachments(kept);
        } catch {
          /* locked: the list is cleared by the lock anyway */
        }
      })();
    });
  }, [disappearing, conversationId, messageStore, pageSize]);

  // Round 6: incoming messages shown on this screen start their disappearing clock now.
  // Phase 3 round 1: showing them also marks them read (badge) and tells our other devices
  // (batched, padded, after a random delay) — same path for 1:1 and group rooms.
  const displayedRef = useRef(new Set<string>());
  useEffect(() => {
    if (!conversationId || !dbReady || AppState.currentState === "background") return;
    void messageNotificationCoordinator?.clearForConversation(conversationId);
    if (!disappearing && !syncService?.markMessagesRead) return;
    const shown = messages.filter(
      (m) => m.direction === "incoming" && m.kind !== "system" && !displayedRef.current.has(m.id),
    );
    if (shown.length === 0) return;
    for (const m of shown) displayedRef.current.add(m.id);
    if (syncService?.markMessagesRead) {
      void syncService.markMessagesRead(conversationId, shown).catch(() => undefined);
      return;
    }
    void disappearing?.markDisplayed(shown.map((m) => m.id)).catch(() => undefined);
  }, [messages, disappearing, syncService, conversationId, dbReady, messageNotificationCoordinator]);

  return {
    messages,
    attachments,
    loading,
    loadingOlder,
    hasMore,
    pageSize,
    reload,
    loadOlder,
  };
}
