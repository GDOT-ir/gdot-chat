import type { RefObject } from "react";
import { PanResponder, type PanResponderInstance } from "react-native";

import type { SendBlockedBanner } from "@/components/identity/send-blocked-banner";
import type { VideoMessageHandle } from "@/components/video-message";
import type { ComposerDraftHandle } from "@/hooks/use-composer-draft";

export const HOLD_MS = 320;
export const TAP_MAX_MS = 260;
/** Swipe FAB left by this distance (px) then release to cancel recording. */
export const FAB_CANCEL_DRAG_PX = 100;
export const EMPTY_PAN_HANDLERS: PanResponderInstance["panHandlers"] = PanResponder.create({}).panHandlers;

export type RoomVideoOverlayHandle = {
  attachRef: (target: RefObject<VideoMessageHandle | null>) => void;
  setState: (active: boolean, elapsedMs: number) => void;
};

export type RoomComposerTestIDs = {
  input: string;
  attach: string;
  attachPrefix: string;
  recordHint: string;
  sendButton: string;
  sendWrapper?: string;
  actionsWrapper?: string;
  voiceControlsWrapper?: string;
};

export type RoomComposerHandle = {
  setError: (message: string | null) => void;
};

export type RoomComposerProps = {
  mode: "direct" | "group";
  conversationId: string;
  draft: ComposerDraftHandle;
  getDraft: () => string;
  setDraft: (text: string) => void;
  clearDraft: () => void;
  sendBlockMessage: string | null;
  composerBlocked: Parameters<typeof SendBlockedBanner>[0]["block"];
  onReloadMessages: () => Promise<void> | void;
  onOpenChatSettings?: () => void;
  onRecordingLiveChange?: (live: boolean) => void;
  videoOverlayRef?: RefObject<RoomVideoOverlayHandle | null>;
  autoFocusOnMount?: boolean;
  discardVoiceOnBlur?: boolean;
  testIDs: RoomComposerTestIDs;
};

export type PanCallbacks = {
  onStart: () => boolean;
  onMoveShouldSet: () => boolean;
  onGrant: () => void;
  onMove: (_: unknown, g: { dx: number; dy: number }) => void;
  onEnd: () => void;
};

export type MediaCaptureResult = {
  uri: string;
  durationMs: number;
};
