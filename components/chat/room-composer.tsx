import React, {
  forwardRef,
  memo,
  useCallback,
  useImperativeHandle,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { StyleSheet, View } from "react-native";

import { ErrorHandlerButton } from "@/components/error-handler-button";
import { FirstContactConsentBanner } from "@/components/chat/first-contact-consent-banner";
import { IdentifiedDeliveryBanner } from "@/components/chat/identified-delivery-banner";
import { SendBlockedBanner } from "@/components/identity/send-blocked-banner";
import { MeshOfflineBanner } from "@/components/mesh/mesh-offline-banner";
import { useAppServices } from "@/lib/services/app-services-context";
import { useInputStore } from "@/stores/input-store";
import { useColors } from "@/stores/theme-store";
import { RoomBottomBar } from "./room-layout";
import { useRoomInitialLoading } from "./room-message-list";
import { ComposerActionArea } from "./composer/composer-action-area";
import { ComposerAttachmentControls } from "./composer/composer-attachment-controls";
import { ComposerInputShell } from "./composer/composer-input-shell";
import { RoomVideoOverlay } from "./composer/room-video-overlay";
import type {
  MediaCaptureResult,
  RoomComposerHandle,
  RoomComposerProps,
  RoomComposerTestIDs,
  RoomVideoOverlayHandle,
} from "./composer/types";
import { useComposerMediaSend } from "./composer/use-composer-media-send";
import { useComposerRecording } from "./composer/use-composer-recording";

export { RoomVideoOverlay };
export type {
  RoomComposerHandle,
  RoomComposerProps,
  RoomComposerTestIDs,
  RoomVideoOverlayHandle,
};

/**
 * Self-contained chat composer and voice/video hold-to-record subtree shared by ChatRoom and
 * GroupRoom. Delegates input focus/animations, attachment modals, recording state/gestures, and
 * action buttons into memoized sub-components so typing, focus, and attachment UI changes stay
 * isolated from sibling controls and the message list.
 */
export const RoomComposer = memo(
  forwardRef<RoomComposerHandle, RoomComposerProps>(function RoomComposer(
    {
      mode,
      conversationId,
      draft,
      getDraft,
      setDraft,
      clearDraft,
      sendBlockMessage,
      composerBlocked,
      onReloadMessages,
      onOpenChatSettings,
      onRecordingLiveChange,
      videoOverlayRef,
      autoFocusOnMount = false,
      discardVoiceOnBlur = false,
      testIDs,
    },
    ref,
  ) {
    const { hardwareKeys, syncService } = useAppServices();
    const [needsFirstContactConsent, setNeedsFirstContactConsent] = useState(false);
    const [needsIdentifiedOptIn, setNeedsIdentifiedOptIn] = useState(false);
    const [consentBusy, setConsentBusy] = useState(false);
    const [consentCheckedFor, setConsentCheckedFor] = useState<string | null>(null);
    const [identifiedCheckedFor, setIdentifiedCheckedFor] = useState<string | null>(null);
    useRoomInitialLoading(
      mode === "direct" &&
        Boolean(conversationId) &&
        ((typeof syncService?.needsFirstContactConsent === "function" &&
          consentCheckedFor !== conversationId) ||
          (typeof syncService?.needsIdentifiedDeliveryOptIn === "function" &&
            identifiedCheckedFor !== conversationId)),
    );
    const colors = useColors();
    const [composerError, setComposerError] = useState<string | null>(null);

    const composerMode = useInputStore((state) => state.recordMode);
    const toggleRecordMode = useInputStore((state) => state.toggleRecordMode);
    const recordHintSeen = useInputStore((state) => state.recordHintSeen);
    const markRecordHintSeen = useInputStore((state) => state.markRecordHintSeen);

    useEffect(() => {
      if (mode !== "direct" || !conversationId || typeof syncService?.needsFirstContactConsent !== "function") {
        setNeedsFirstContactConsent(false);
        return;
      }
      let active = true;
      const check = () => {
        void syncService.needsFirstContactConsent(conversationId).then(
          (v) => {
            if (active) {
              setNeedsFirstContactConsent(v);
              setConsentCheckedFor(conversationId);
            }
          },
          () => {
            if (active) {
              setNeedsFirstContactConsent(false);
              setConsentCheckedFor(conversationId);
            }
          },
        );
      };
      check();
      const off = syncService?.onMessagesChanged?.(check);
      return () => { active = false; off?.(); };
    }, [conversationId, mode, syncService]);

    useEffect(() => {
      if (mode !== "direct" || !conversationId || typeof syncService?.needsIdentifiedDeliveryOptIn !== "function") {
        setNeedsIdentifiedOptIn(false);
        return;
      }
      let active = true;
      const check = () => {
        void syncService.needsIdentifiedDeliveryOptIn(conversationId).then(
          (v) => {
            if (active) {
              setNeedsIdentifiedOptIn(v);
              setIdentifiedCheckedFor(conversationId);
            }
          },
          () => {
            if (active) {
              setNeedsIdentifiedOptIn(false);
              setIdentifiedCheckedFor(conversationId);
            }
          },
        );
      };
      check();
      const off = syncService?.onMessagesChanged?.(check);
      return () => { active = false; off?.(); };
    }, [conversationId, mode, syncService]);

    const confirmFirstContact = useCallback(() => {
      if (mode !== "direct" || !conversationId || typeof syncService?.confirmFirstContactIdentified !== "function") return;
      setConsentBusy(true);
      void syncService.confirmFirstContactIdentified(conversationId).then(
        () => setNeedsFirstContactConsent(false),
        (e: unknown) => setComposerError(e instanceof Error ? e.message : "Could not confirm first message."),
      ).finally(() => setConsentBusy(false));
    }, [conversationId, mode, syncService]);

    const dismissError = useCallback(() => setComposerError(null), []);
    const onError = useCallback((m: string) => setComposerError(m), []);
    const handleReload = useCallback(() => {
      void onReloadMessages();
    }, [onReloadMessages]);

    useImperativeHandle(
      ref,
      () => ({
        setError(message) {
          setComposerError(message);
        },
      }),
      [],
    );

    const sendVoiceMediaRef = useRef<(result: MediaCaptureResult) => Promise<void>>(
      async () => undefined,
    );
    const sendVideoMediaRef = useRef<(result: MediaCaptureResult) => Promise<void>>(
      async () => undefined,
    );

    const recording = useComposerRecording({
      mode,
      conversationId,
      composerMode,
      toggleRecordMode,
      discardVoiceOnBlur,
      onRecordingLiveChange,
      videoOverlayRef,
      onError,
      onSendVoiceMedia: sendVoiceMediaRef,
      onSendVideoMedia: sendVideoMediaRef,
    });

    const { sendTextMessage, sendVoiceMedia, sendVideoMedia } = useComposerMediaSend({
      mode,
      conversationId,
      getDraft,
      setDraft,
      clearDraft,
      sendBlockMessage: sendBlockMessage ?? (needsFirstContactConsent ? "Confirm the notice above before sending your first non-anonymous message." : null),
      onReloadMessages,
      onError,
      resetComposerAfterSend: recording.resetComposerAfterSend,
    });

    useLayoutEffect(() => {
      sendVoiceMediaRef.current = sendVoiceMedia;
      sendVideoMediaRef.current = sendVideoMedia;
    }, [sendVideoMedia, sendVoiceMedia]);

    return (
      <>
        <MeshOfflineBanner />
        <SendBlockedBanner source={hardwareKeys} block={composerBlocked} />
        <FirstContactConsentBanner
          visible={mode === "direct" && needsFirstContactConsent}
          busy={consentBusy}
          onConfirm={confirmFirstContact}
        />
        <IdentifiedDeliveryBanner
          visible={mode === "direct" && !needsFirstContactConsent && needsIdentifiedOptIn}
          onOpenSettings={onOpenChatSettings}
        />
        <RoomBottomBar
          testID={mode === "direct" ? "chat-composer-bar" : "group-composer-bar"}
          basePaddingBottom={10}
          style={[
            styles.composerShell,
            {
              borderTopColor: colors.surfaceBorder,
              backgroundColor: colors.surfaceElevated,
            },
          ]}
        >
          <ErrorHandlerButton message={composerError} onDismiss={dismissError} />
          <View style={styles.inputRow}>
            <ComposerInputShell
              mode={mode}
              draft={draft}
              inputTestID={testIDs.input}
              autoFocusOnMount={autoFocusOnMount}
              recordingLive={recording.recordingLive}
              showVoiceRecordingMeter={recording.showVoiceRecordingMeter}
              showVideoRecordingMeter={recording.showVideoRecordingMeter}
              voiceLocked={recording.voiceLocked}
              videoLocked={recording.videoLocked}
              recordElapsedMs={recording.recordElapsedMs}
              onChangeDraft={setDraft}
              onVoiceSlideCancel={recording.onVoiceSlideCancel}
              onVideoSlideCancel={recording.onVideoSlideCancel}
            />
            <ComposerAttachmentControls
              mode={mode}
              conversationId={conversationId}
              recordingLive={recording.recordingLive}
              sendBlockMessage={sendBlockMessage}
              attachTestID={testIDs.attach}
              attachPrefix={testIDs.attachPrefix}
              onError={onError}
              onProgress={handleReload}
            />
            <ComposerActionArea
              mode={mode}
              draft={draft}
              composerMode={composerMode}
              toggleRecordMode={toggleRecordMode}
              recordingLive={recording.recordingLive}
              voiceRecordingActive={recording.voiceRecordingActive}
              videoRecordingActive={recording.videoRecordingActive}
              voiceLocked={recording.voiceLocked}
              videoLocked={recording.videoLocked}
              dragY={recording.dragY}
              recordElapsedMs={recording.recordElapsedMs}
              showVoiceRecordingMeter={recording.showVoiceRecordingMeter}
              showVideoRecordingMeter={recording.showVideoRecordingMeter}
              panHandlers={recording.panHandlers}
              slideCancelFabX={recording.slideCancelFabX}
              holdRecordControlsRef={recording.holdRecordControlsRef}
              sendBlockMessage={sendBlockMessage}
              recordHintSeen={recordHintSeen}
              onDismissRecordHint={markRecordHintSeen}
              onSendText={sendTextMessage}
              onSendLocked={recording.handleSendLocked}
              sendButtonTestID={testIDs.sendButton}
              sendWrapperTestID={testIDs.sendWrapper}
              actionsWrapperTestID={testIDs.actionsWrapper}
              voiceControlsWrapperTestID={testIDs.voiceControlsWrapper}
              recordHintTestID={testIDs.recordHint}
            />
          </View>
        </RoomBottomBar>
      </>
    );
  }),
);

const styles = StyleSheet.create({
  composerShell: {
    borderTopWidth: 1,
    paddingHorizontal: 12,
    paddingTop: 8,
    zIndex: 14,
    elevation: 14,
  },
  inputRow: {
    flexDirection: "row",
    alignItems: "flex-end",
    position: "relative",
    backgroundColor: "transparent",
  },
});
