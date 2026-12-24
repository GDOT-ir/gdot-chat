import React, {
  forwardRef,
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from "react";

import { ReactionPicker } from "@/components/reactions/reaction-picker";

export type ReactionAnchor = { x: number; y: number };

export type RoomReactionOverlayHandle = {
  open: (messageId: string, anchor: ReactionAnchor) => void;
  close: () => void;
};

export type RoomReactionOverlayProps = {
  onSelect: (messageId: string, emoji: string) => boolean;
  onHighlightChange?: (highlight: { messageId: string; emoji: string } | null) => void;
};

/**
 * Self-contained reaction picker overlay. Long-press open/close state lives here so opening or
 * dismissing the picker never re-renders ChatRoom, GroupRoom, or FlashList.
 */
export const RoomReactionOverlay = memo(
  forwardRef<RoomReactionOverlayHandle, RoomReactionOverlayProps>(
    function RoomReactionOverlay({ onSelect, onHighlightChange }, ref) {
      const [visible, setVisible] = useState(false);
      const [anchor, setAnchor] = useState<ReactionAnchor>({ x: 0, y: 0 });
      const messageIdRef = useRef<string | null>(null);
      const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

      useEffect(() => {
        return () => {
          if (highlightTimerRef.current) {
            clearTimeout(highlightTimerRef.current);
            highlightTimerRef.current = null;
          }
        };
      }, []);

      const close = useCallback(() => {
        setVisible(false);
      }, []);

      useImperativeHandle(
        ref,
        () => ({
          open(messageId, nextAnchor) {
            messageIdRef.current = messageId;
            setAnchor(nextAnchor);
            setVisible(true);
          },
          close,
        }),
        [close],
      );

      const handleSelect = useCallback(
        (emoji: string) => {
          const targetId = messageIdRef.current;
          if (!targetId) {
            setVisible(false);
            return;
          }
          const accepted = onSelect(targetId, emoji);
          if (!accepted) {
            setVisible(false);
            return;
          }
          onHighlightChange?.({ messageId: targetId, emoji });
          if (highlightTimerRef.current) {
            clearTimeout(highlightTimerRef.current);
          }
          highlightTimerRef.current = setTimeout(() => {
            highlightTimerRef.current = null;
            onHighlightChange?.(null);
          }, 500);
        },
        [onHighlightChange, onSelect],
      );

      return (
        <ReactionPicker
          visible={visible}
          anchorX={anchor.x}
          anchorY={anchor.y}
          onClose={close}
          onSelect={handleSelect}
        />
      );
    },
  ),
);
