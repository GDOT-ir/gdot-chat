import React from "react";
import { Pressable, StyleSheet } from "react-native";

import { IconSymbol } from "@/components/ui/icon-symbol";

import { t } from "@/lib/i18n";
/** Opacity of the greyed-out send button. */
export const COMPOSER_SEND_DISABLED_OPACITY = 0.4;

export type ComposerSendButtonProps = {
  onPress: () => void;
  color: string;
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

/** GC-15: the action button while the text box has text (and the greyed-out one while blocked). */
export function ComposerSendButton({
  onPress,
  color,
  iconColor,
  disabled = false,
  disabledReason,
  testID = "composer-send-button",
}: ComposerSendButtonProps) {
  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={t("composer.sendA11y")}
      accessibilityHint={disabled ? disabledReason : undefined}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={disabled ? undefined : onPress}
      style={[styles.button, { backgroundColor: color }, disabled && { opacity: COMPOSER_SEND_DISABLED_OPACITY }]}
    >
      <IconSymbol name="paperplane.fill" size={22} color={iconColor} />
    </Pressable>
  );
}

const styles = StyleSheet.create({
  button: {
    width: 44,
    height: 44,
    borderRadius: 22,
    alignItems: "center",
    justifyContent: "center",
  },
});
