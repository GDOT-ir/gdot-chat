import React, { memo, useCallback, type RefObject } from "react";
import { StyleSheet, View, type PanResponderInstance } from "react-native";
import type { SharedValue } from "react-native-reanimated";

import { ComposerActionSlot } from "@/components/composer/composer-action-slot";
import { ComposerSendButton } from "@/components/composer/composer-send-button";
import {
  HoldRecordControls,
  type HoldRecordControlsHandle,
} from "@/components/hold-record-controls";
import { VIDEO_RECORD_MAX_MS, VOICE_RECORD_MAX_MS } from "@/lib/config";
import type { ComposerDraftHandle } from "@/hooks/use-composer-draft";
import type { RecordMode } from "@/stores/input-store";
import { useColors } from "@/stores/theme-store";

export type ComposerActionAreaProps = {
  mode: "direct" | "group";
  draft: ComposerDraftHandle;
  composerMode: RecordMode;
  toggleRecordMode: () => void;
  recordingLive: boolean;
  voiceRecordingActive: boolean;
  videoRecordingActive: boolean;
  voiceLocked: boolean;
  videoLocked: boolean;
  dragY: number;
  recordElapsedMs: number;
  showVoiceRecordingMeter: boolean;
  showVideoRecordingMeter: boolean;
  panHandlers: PanResponderInstance["panHandlers"];
  slideCancelFabX: SharedValue<number>;
  holdRecordControlsRef: RefObject<HoldRecordControlsHandle | null>;
  sendBlockMessage: string | null;
  recordHintSeen: boolean;
  onDismissRecordHint: () => void;
  onSendText: () => void;
  onSendLocked: () => void;
  sendButtonTestID: string;
  sendWrapperTestID?: string;
  actionsWrapperTestID?: string;
  voiceControlsWrapperTestID?: string;
  recordHintTestID: string;
};

/**
 * Memoized morphing record / send action slot. Isolated from typing keystrokes (only subscribes
 * to draft emptiness inside ComposerActionSlot) and from input focus/blur or attachment modal state.
 */
export const ComposerActionArea = memo(function ComposerActionArea({
  mode,
  draft,
  composerMode,
  toggleRecordMode,
  recordingLive,
  voiceRecordingActive,
  videoRecordingActive,
  voiceLocked,
  videoLocked,
  dragY,
  recordElapsedMs,
  showVoiceRecordingMeter,
  showVideoRecordingMeter,
  panHandlers,
  slideCancelFabX,
  holdRecordControlsRef,
  sendBlockMessage,
  recordHintSeen,
  onDismissRecordHint,
  onSendText,
  onSendLocked,
  sendButtonTestID,
  sendWrapperTestID,
  actionsWrapperTestID,
  voiceControlsWrapperTestID,
  recordHintTestID,
}: ComposerActionAreaProps) {
  const colors = useColors();

  const renderRecordControls = useCallback(() => {
    const controls = (
      <HoldRecordControls
        ref={holdRecordControlsRef}
        onSwitchMode={toggleRecordMode}
        mode={composerMode}
        recording={
          mode === "group"
            ? composerMode === "voice"
              ? voiceRecordingActive
              : videoRecordingActive
            : recordingLive
        }
        locked={composerMode === "voice" ? voiceLocked : videoLocked}
        dragY={dragY}
        elapsedMs={recordElapsedMs}
        maxDurationMs={
          composerMode === "video" ? VIDEO_RECORD_MAX_MS : VOICE_RECORD_MAX_MS
        }
        hideFloatingTimer={showVoiceRecordingMeter || showVideoRecordingMeter}
        panHandlers={panHandlers}
        onSendLocked={onSendLocked}
        slideFabX={slideCancelFabX}
        accentColor={colors.primary}
        iconColor={colors.onPrimary}
      />
    );
    if (voiceControlsWrapperTestID) {
      return <View pointerEvents="box-none" testID={voiceControlsWrapperTestID}>{controls}</View>;
    }
    return controls;
  }, [
    colors.onPrimary,
    colors.primary,
    composerMode,
    dragY,
    holdRecordControlsRef,
    mode,
    onSendLocked,
    panHandlers,
    recordElapsedMs,
    recordingLive,
    showVideoRecordingMeter,
    showVoiceRecordingMeter,
    slideCancelFabX,
    toggleRecordMode,
    videoLocked,
    videoRecordingActive,
    voiceControlsWrapperTestID,
    voiceLocked,
    voiceRecordingActive,
  ]);

  const renderSendButton = useCallback(() => {
    const button = (
      <ComposerSendButton
        onPress={onSendText}
        color={colors.primary}
        iconColor={colors.onPrimary}
        disabled={!!sendBlockMessage}
        disabledReason={sendBlockMessage ?? undefined}
        testID={sendButtonTestID}
      />
    );
    if (sendWrapperTestID) {
      return <View pointerEvents="box-none" testID={sendWrapperTestID}>{button}</View>;
    }
    return button;
  }, [
    colors.onPrimary,
    colors.primary,
    onSendText,
    sendBlockMessage,
    sendButtonTestID,
    sendWrapperTestID,
  ]);

  return (
    <View pointerEvents="box-none" style={styles.actionSlot} testID={actionsWrapperTestID ?? "chat-composer-actions"}>
      <ComposerActionSlot
        draft={draft}
        recordingLive={recordingLive}
        sendBlockMessage={sendBlockMessage}
        recordHintSeen={recordHintSeen}
        onDismissRecordHint={onDismissRecordHint}
        recordHintTestID={recordHintTestID}
        renderRecordControls={renderRecordControls}
        renderSendButton={renderSendButton}
      />
    </View>
  );
});

const styles = StyleSheet.create({
  actionSlot: {
    position: "absolute",
    right: 0,
    bottom: 0,
    zIndex: 16,
    elevation: 16,
  },
});
