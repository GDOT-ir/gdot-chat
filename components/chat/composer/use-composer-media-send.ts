import * as Haptics from "expo-haptics";
import { useCallback } from "react";

import {
  assertMessageTextWithinLimit,
  MESSAGE_TOO_LONG_ERROR,
} from "@/lib/protocol/message-limits";
import { useAppServices } from "@/lib/services/app-services-context";
import { isSendNotQueued } from "@/lib/session/send-errors";
import type { MediaCaptureResult } from "./types";
import { friendlyErrorMessage } from "@/lib/ui/friendly-error";

import { t } from "@/lib/i18n";
type Params = {
  mode: "direct" | "group";
  conversationId: string;
  getDraft: () => string;
  setDraft: (text: string) => void;
  clearDraft: () => void;
  sendBlockMessage: string | null;
  onReloadMessages: () => Promise<void> | void;
  onError: (message: string) => void;
  resetComposerAfterSend: () => void;
};

/**
 * Optimistic text, voice, and video senders shared by direct and group composers.
 */
export function useComposerMediaSend({
  mode,
  conversationId,
  getDraft,
  setDraft,
  clearDraft,
  sendBlockMessage,
  onReloadMessages,
  onError,
  resetComposerAfterSend,
}: Params) {
  const { syncService, groupStore } = useAppServices();

  const sendTextMessage = useCallback(() => {
    const trimmed = getDraft().trim();
    if (!trimmed || (mode === "group" && !conversationId)) return;
    if (sendBlockMessage) {
      onError(sendBlockMessage);
      return;
    }
    try {
      assertMessageTextWithinLimit(trimmed);
    } catch {
      onError(MESSAGE_TOO_LONG_ERROR);
      return;
    }
    clearDraft();
    resetComposerAfterSend();
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    const sendPromise =
      mode === "group"
        ? syncService
            .sendGroupOutgoing(conversationId, trimmed)
            .then(() =>
              groupStore.touchPreview(
                conversationId,
                trimmed.slice(0, 120),
                Date.now(),
              ),
            )
        : syncService.sendOutgoing(conversationId, trimmed);
    void sendPromise.catch((e: unknown) => {
      if (isSendNotQueued(e) && getDraft().length === 0) setDraft(trimmed);
      onError(friendlyErrorMessage(e, t("composer.sendFailed"), "use-composer-media-send"));
    });
  }, [
    clearDraft,
    conversationId,
    getDraft,
    groupStore,
    mode,
    onError,
    resetComposerAfterSend,
    sendBlockMessage,
    setDraft,
    syncService,
  ]);

  const sendVoiceMedia = useCallback(
    async (result: MediaCaptureResult) => {
      if (mode === "group" && !conversationId) return;
      try {
        if (sendBlockMessage) {
          onError(sendBlockMessage);
          return;
        }
        resetComposerAfterSend();
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
        const payload = {
          uri: result.uri,
          kind: "voice" as const,
          mimeType: "audio/mp4",
          durationMs: result.durationMs,
        };
        if (mode === "group") {
          await syncService.sendGroupOutgoingMedia(conversationId, payload);
          clearDraft();
        } else {
          await syncService.sendOutgoingMedia(conversationId, payload);
        }
        void onReloadMessages();
      } catch (e) {
        onError(
          friendlyErrorMessage(e, t("composer.sendVoiceFailed"), "use-composer-media-send"),
        );
      }
    },
    [
      clearDraft,
      conversationId,
      mode,
      onError,
      onReloadMessages,
      resetComposerAfterSend,
      sendBlockMessage,
      syncService,
    ],
  );

  const sendVideoMedia = useCallback(
    async (result: MediaCaptureResult) => {
      if (mode === "group" && !conversationId) return;
      try {
        if (sendBlockMessage) {
          onError(sendBlockMessage);
          return;
        }
        resetComposerAfterSend();
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
        const payload = {
          uri: result.uri,
          kind: "video" as const,
          mimeType: "video/mp4",
          durationMs: result.durationMs,
        };
        if (mode === "group") {
          await syncService.sendGroupOutgoingMedia(conversationId, payload);
        } else {
          await syncService.sendOutgoingMedia(conversationId, payload);
        }
        void onReloadMessages();
      } catch (e) {
        onError(
          friendlyErrorMessage(e, t("composer.sendVideoFailed"), "use-composer-media-send"),
        );
      }
    },
    [
      conversationId,
      mode,
      onError,
      onReloadMessages,
      resetComposerAfterSend,
      sendBlockMessage,
      syncService,
    ],
  );

  return { sendTextMessage, sendVoiceMedia, sendVideoMedia };
}
