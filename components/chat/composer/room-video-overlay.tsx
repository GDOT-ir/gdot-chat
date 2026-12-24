import React, {
  forwardRef,
  memo,
  useCallback,
  useImperativeHandle,
  useRef,
  useState,
  type RefObject,
} from "react";
import { Platform } from "react-native";

import { VideoMessage, type VideoMessageHandle } from "@/components/video-message";
import type { RoomVideoOverlayHandle } from "./types";

/**
 * Full-room overlay wrapper for the circular VideoMessage camera preview. Controlled imperatively
 * by RoomComposer so 200ms recording timer ticks never re-render ChatRoom, GroupRoom, or FlashList.
 */
export const RoomVideoOverlay = memo(
  forwardRef<RoomVideoOverlayHandle>(function RoomVideoOverlay(_props, ref) {
    const [state, setState] = useState<{ active: boolean; elapsedMs: number }>({
      active: false,
      elapsedMs: 0,
    });
    const targetRef = useRef<RefObject<VideoMessageHandle | null> | null>(null);

    const bindVideoMessage = useCallback((node: VideoMessageHandle | null) => {
      if (targetRef.current) {
        targetRef.current.current = node;
      }
    }, []);

    useImperativeHandle(
      ref,
      () => ({
        attachRef(target) {
          targetRef.current = target;
        },
        setState(active, elapsedMs) {
          setState((prev) =>
            prev.active === active && prev.elapsedMs === elapsedMs
              ? prev
              : { active, elapsedMs },
          );
        },
      }),
      [],
    );

    if (Platform.OS === "web" || !state.active) return null;
    return (
      <VideoMessage
        ref={bindVideoMessage}
        active={state.active}
        elapsedMs={state.elapsedMs}
      />
    );
  }),
);
