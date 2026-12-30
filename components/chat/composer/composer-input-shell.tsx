import { useKeyboardPrivacyProps } from "@/lib/ui/keyboard-privacy-props";
import { NO_SHADOW, useLighterMode } from "@/lib/ui/lighter-mode";
import React, { memo, useCallback, useEffect, useRef, useState } from "react";
import { LayoutChangeEvent, StyleSheet, View } from "react-native";
import Animated, {
  cancelAnimation,
  Easing,
  interpolate,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";

import { ComposerDraftInput } from "@/components/composer/composer-draft-input";
import { RecordingSlideMeter } from "@/components/recording-slide-meter";
import { TextInput } from "@/components/ui/activity-text-input";
import type { ComposerDraftHandle } from "@/hooks/use-composer-draft";
import { MAX_MESSAGE_TEXT_CHARS } from "@/lib/protocol/message-limits";
import { useColors } from "@/stores/theme-store";

import { t } from "@/lib/i18n";
export type ComposerInputShellProps = {
  mode: "direct" | "group";
  draft: ComposerDraftHandle;
  inputTestID: string;
  autoFocusOnMount: boolean;
  recordingLive: boolean;
  showVoiceRecordingMeter: boolean;
  showVideoRecordingMeter: boolean;
  voiceLocked: boolean;
  videoLocked: boolean;
  recordElapsedMs: number;
  onChangeDraft: (text: string) => void;
  onVoiceSlideCancel: () => void;
  onVideoSlideCancel: () => void;
};

/**
 * Memoized composer input box + focus neon sweep + active recording slide meter.
 * Isolates focus/blur animations and keystrokes from attachment and record/send controls.
 */
export const ComposerInputShell = memo(function ComposerInputShell({
  mode,
  draft,
  inputTestID,
  autoFocusOnMount,
  recordingLive,
  showVoiceRecordingMeter,
  showVideoRecordingMeter,
  voiceLocked,
  videoLocked,
  recordElapsedMs,
  onChangeDraft,
  onVoiceSlideCancel,
  onVideoSlideCancel,
}: ComposerInputShellProps) {
  const colors = useColors();
  const { lighterInterface } = useLighterMode();
  const [inputFocused, setInputFocused] = useState(false);
  const inputRef = useRef<TextInput>(null);
  const keyboardPrivacy = useKeyboardPrivacyProps();
  const shellW = useSharedValue(260);
  const sweep = useSharedValue(0);
  const neonVisible = useSharedValue(0);

  useEffect(() => {
    if (!autoFocusOnMount) return;
    const id = requestAnimationFrame(() => {
      inputRef.current?.focus();
    });
    return () => cancelAnimationFrame(id);
  }, [autoFocusOnMount]);

  useEffect(() => {
    if (!inputFocused) {
      cancelAnimation(sweep);
      cancelAnimation(neonVisible);
      sweep.value = 0;
      neonVisible.value = 0;
      return;
    }
    neonVisible.value = 1;
    sweep.value = 0;
    sweep.value = withTiming(
      1,
      {
        duration: mode === "direct" ? 480 : 1600,
        easing: mode === "direct" ? Easing.out(Easing.cubic) : Easing.linear,
      },
      (finished) => {
        "worklet";
        if (finished || mode === "group") {
          neonVisible.value = withTiming(0, { duration: 200 });
        }
      },
    );
  }, [inputFocused, mode, neonVisible, sweep]);

  const neonBarStyle = useAnimatedStyle(() => {
    if (mode === "group") {
      return {
        position: "absolute" as const,
        left: 0,
        top: 0,
        bottom: 0,
        width: 48,
        transform: [{ translateX: (shellW.value + 48) * sweep.value - 48 }],
        opacity: neonVisible.value,
        backgroundColor: colors.accentGlow ?? colors.tint,
      };
    }
    const barW = Math.max(28, shellW.value * 0.34);
    return {
      position: "absolute" as const,
      top: 0,
      left: 0,
      height: 3,
      width: barW,
      borderRadius: 2,
      opacity: neonVisible.value,
      backgroundColor: colors.accentGlow,
      shadowColor: colors.accentGlow,
      shadowOpacity: 0.9,
      shadowRadius: 10,
      shadowOffset: { width: 0, height: 0 },
      elevation: 4,
      transform: [
        {
          translateX: interpolate(
            sweep.value,
            [0, 1],
            [-barW, Math.max(0, shellW.value)],
          ),
        },
      ],
    };
  }, [colors.accentGlow, colors.tint, mode, neonVisible, shellW, sweep]);

  const onInputShellLayout = useCallback(
    (e: LayoutChangeEvent) => {
      shellW.set(e.nativeEvent.layout.width);
    },
    [shellW],
  );

  const handleFocus = useCallback(() => setInputFocused(true), []);
  const handleBlur = useCallback(() => setInputFocused(false), []);

  return (
    <View
      style={[
        styles.inputShell,
        recordingLive && styles.inputShellRecording,
        {
          borderColor: colors.inputBorder,
          backgroundColor: colors.inputFill,
        },
      ]}
      onLayout={onInputShellLayout}
    >
      {showVoiceRecordingMeter ? (
        <RecordingSlideMeter
          variant="voice"
          locked={voiceLocked}
          elapsedMs={recordElapsedMs}
          onSlideCancel={onVoiceSlideCancel}
        />
      ) : showVideoRecordingMeter ? (
        <RecordingSlideMeter
          variant="video"
          locked={videoLocked}
          elapsedMs={recordElapsedMs}
          onSlideCancel={onVideoSlideCancel}
        />
      ) : (
        <>
          {inputFocused ? (
            <View pointerEvents="none" style={styles.neonClip} testID="composer-neon-overlay">
              <Animated.View style={[neonBarStyle, lighterInterface && NO_SHADOW]} />
            </View>
          ) : null}
          <ComposerDraftInput
            {...keyboardPrivacy}
            ref={inputRef}
            testID={inputTestID}
            style={[styles.input, { color: colors.text }]}
            placeholder={t("composer.placeholder")}
            placeholderTextColor={colors.textMuted}
            draft={draft}
            editable={!recordingLive}
            maxLength={MAX_MESSAGE_TEXT_CHARS}
            onChangeDraft={onChangeDraft}
            onFocus={handleFocus}
            onBlur={handleBlur}
          />
        </>
      )}
    </View>
  );
});

const styles = StyleSheet.create({
  inputShell: {
    flex: 1,
    marginEnd: 6,
    minHeight: 44,
    justifyContent: "center",
    borderWidth: 1.5,
    borderRadius: 22,
    overflow: "hidden",
    position: "relative",
  },
  inputShellRecording: {
    marginEnd: 52,
  },
  neonClip: {
    ...StyleSheet.absoluteFill,
    borderRadius: 20,
    overflow: "hidden",
    zIndex: 1,
    pointerEvents: "none",
  },
  input: {
    borderRadius: 20,
    paddingHorizontal: 14,
    paddingVertical: 10,
    fontSize: 16,
    backgroundColor: "transparent",
    minHeight: 40,
    zIndex: 2,
  },
});
