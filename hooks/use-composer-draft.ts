import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from "react";

import { useAppLock } from "@/lib/providers/app-lock-provider";
import { useAppServices } from "@/lib/services/app-services-context";

const DRAFT_SAVE_MS = 400;

/**
 * The composer text lives outside React state of the chat screen: only the text box subscribes
 * to every keystroke ({@link useDraftText}); the small action slot subscribes to
 * {@link useDraftHasText} alone (it flips the morphing send / record button). The chat screen
 * itself subscribes to neither, so typing (including the first character) never re-renders the
 * whole chat screen and its message list.
 */
export type ComposerDraftHandle = {
  get(): string;
  subscribe(listener: () => void): () => void;
};

type DraftCell = ComposerDraftHandle & { put(text: string): void };

function createDraftCell(): DraftCell {
  let text = "";
  const listeners = new Set<() => void>();
  return {
    get: () => text,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    put(next) {
      if (next === text) return;
      text = next;
      for (const l of [...listeners]) l();
    },
  };
}

/** Subscribe a component (the text box) to the full draft text. */
export function useDraftText(handle: ComposerDraftHandle): string {
  return useSyncExternalStore(handle.subscribe, handle.get, handle.get);
}

/**
 * Subscribe a component to "is the draft non-blank" only. The snapshot is a boolean, so the
 * component re-renders solely when the draft flips between empty and non-empty.
 */
export function useDraftHasText(handle: ComposerDraftHandle): boolean {
  const getSnapshot = useCallback(() => handle.get().trim().length > 0, [handle]);
  return useSyncExternalStore(handle.subscribe, getSnapshot, getSnapshot);
}

/** Composer draft backed by SQLCipher (not AsyncStorage). */
export function useComposerDraft(conversationId: string) {
  const { draftStore } = useAppServices();
  const { dbReady } = useAppLock();
  const cell = useMemo(() => createDraftCell(), []);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (!dbReady || !conversationId) {
      cell.put("");
      return;
    }
    let cancelled = false;
    void draftStore.get(conversationId).then((saved) => {
      if (!cancelled) cell.put(saved);
    });
    return () => {
      cancelled = true;
    };
  }, [cell, conversationId, dbReady, draftStore]);

  useEffect(() => {
    return () => {
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    };
  }, []);

  const setDraft = useCallback(
    (text: string) => {
      cell.put(text);
      if (!dbReady || !conversationId) return;

      if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
      saveTimerRef.current = setTimeout(() => {
        saveTimerRef.current = null;
        void draftStore.set(conversationId, text);
      }, DRAFT_SAVE_MS);
    },
    [cell, conversationId, dbReady, draftStore],
  );

  const clearDraft = useCallback(() => {
    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    cell.put("");
    if (dbReady && conversationId) {
      void draftStore.clear(conversationId);
    }
  }, [cell, conversationId, dbReady, draftStore]);

  const getDraft = useCallback(() => cell.get(), [cell]);

  return { draft: cell as ComposerDraftHandle, getDraft, setDraft, clearDraft };
}
