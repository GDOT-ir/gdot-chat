import { useCallback, useEffect, useRef } from "react";
import type { NativeScrollEvent, NativeSyntheticEvent } from "react-native";

import {
  isAtListTop,
  shouldRevealPrependedTopRow,
} from "@/lib/ui/chats-list-top-pin";

type ScrollableList = {
  scrollToOffset: (params: { offset: number; animated?: boolean }) => void;
};

/**
 * Keeps the Chats list at the top when a new row (for example a fresh group invite)
 * is inserted above the current first row while the user is at the top.
 * Only user scrolls change the "at top" state, so the automatic shift done by
 * FlashList itself is not mistaken for the user scrolling away.
 */
export type ChatsListTopPin = ReturnType<typeof useChatsListTopPin>;

export function useChatsListTopPin(firstRowId: string | undefined) {
  const listRef = useRef<ScrollableList | null>(null);
  const pinnedToTop = useRef(true);
  const userScrolling = useRef(false);
  const previousFirstId = useRef<string | undefined>(firstRowId);
  const revealTimers = useRef<ReturnType<typeof setTimeout>[]>([]);

  const cancelReveal = useCallback(() => {
    for (const timer of revealTimers.current) clearTimeout(timer);
    revealTimers.current = [];
  }, []);

  useEffect(() => {
    const previous = previousFirstId.current;
    previousFirstId.current = firstRowId;
    if (shouldRevealPrependedTopRow(previous, firstRowId, pinnedToTop.current)) {
      // FlashList's maintainVisibleContentPosition shifts the list after a row is
      // prepended, and that shift can land after the first scroll back to the top.
      // The later scrolls put the new top row back inside the list, where it can
      // receive taps. They are skipped if the user starts scrolling.
      cancelReveal();
      const toTop = () => {
        if (!pinnedToTop.current || userScrolling.current) return;
        listRef.current?.scrollToOffset({ offset: 0, animated: false });
      };
      toTop();
      revealTimers.current = [setTimeout(toTop, 150), setTimeout(toTop, 400)];
      return cancelReveal;
    }
  }, [firstRowId, cancelReveal]);

  const onScrollBeginDrag = useCallback(() => {
    userScrolling.current = true;
    cancelReveal();
  }, [cancelReveal]);

  const onScroll = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
    if (userScrolling.current) {
      pinnedToTop.current = isAtListTop(event.nativeEvent.contentOffset.y);
    }
  }, []);

  const onScrollEndDrag = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
    pinnedToTop.current = isAtListTop(event.nativeEvent.contentOffset.y);
  }, []);

  const onMomentumScrollEnd = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      pinnedToTop.current = isAtListTop(event.nativeEvent.contentOffset.y);
      userScrolling.current = false;
    },
    [],
  );

  const attachList = useCallback((instance: ScrollableList | null) => {
    listRef.current = instance;
  }, []);

  return {
    attachList,
    onScroll,
    onScrollBeginDrag,
    onScrollEndDrag,
    onMomentumScrollEnd,
  };
}
