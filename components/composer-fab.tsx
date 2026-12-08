import React from "react";
import { Pressable, StyleSheet } from "react-native";

import { DualIconCrossfade } from "@/components/dual-icon-crossfade";

export type ComposerMode = "send" | "voice" | "video";

export type ComposerFabProps = {
  isSendOnly: boolean;
  composerMode: ComposerMode;
  onSendText: () => void;
  onCycleSendEmpty: () => void;
  fabColor: string;
  iconColor: string;
  /**
   * Phase 2 round 0: sending is blocked (software-key fallback, app gate, contact identity changed).
   * The button is greyed out, ignores taps and tells screen readers why; it also stands in for the
   * hold-to-record control, so nothing can be sent or recorded.
   */
  disabled?: boolean;
  disabledReason?: string;
  testID?: string;
};

/** Opacity of the greyed-out send button. */
export const COMPOSER_FAB_DISABLED_OPACITY = 0.4;

export function ComposerFab({
  isSendOnly,
  composerMode,
  onSendText,
  onCycleSendEmpty,
  fabColor,
  iconColor,
  disabled = false,
  disabledReason,
  testID = "composer-send-button",
}: ComposerFabProps) {
  if (disabled) {
    return (
      <Pressable
        testID={testID}
        accessibilityRole="button"
        accessibilityLabel="Send message"
        accessibilityHint={disabledReason}
        accessibilityState={{ disabled: true }}
        disabled
        style={[styles.actionFab, { backgroundColor: fabColor, opacity: COMPOSER_FAB_DISABLED_OPACITY }]}
      >
        <DualIconCrossfade active="send" size={22} color={iconColor} />
      </Pressable>
    );
  }

  if (isSendOnly) {
    return (
      <Pressable
        accessibilityRole="button"
        testID={testID}
        accessibilityLabel="Send message"
        accessibilityState={{ disabled: false }}
        style={[styles.actionFab, { backgroundColor: fabColor }]}
        onPress={onSendText}
      >
        <DualIconCrossfade active="send" size={22} color={iconColor} />
      </Pressable>
    );
  }

  if (composerMode === "send") {
    return (
      <Pressable
        accessibilityRole="button"
        testID={`${testID}-cycle`}
        accessibilityLabel="Switch to voice message"
        style={[styles.actionFab, { backgroundColor: fabColor }]}
        onPress={onCycleSendEmpty}
      >
        <DualIconCrossfade active="send" size={22} color={iconColor} />
      </Pressable>
    );
  }

  return null;
}

const styles = StyleSheet.create({
  actionFab: {
    width: 48,
    height: 48,
    borderRadius: 24,
    alignItems: "center",
    justifyContent: "center",
  },
});
