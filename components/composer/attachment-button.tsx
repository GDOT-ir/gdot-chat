import MaterialIcons from "@expo/vector-icons/MaterialIcons";
import React from "react";
import { ActivityIndicator, Pressable, StyleSheet } from "react-native";

import { t } from "@/lib/i18n";
export const ATTACHMENT_BUTTON_SIZE = 44;

export type AttachmentButtonProps = {
  onPress: () => void;
  color: string;
  iconColor: string;
  /** A picker / send is under way: shows a spinner and ignores taps. */
  busy?: boolean;
  disabled?: boolean;
  disabledReason?: string;
  testID?: string;
};

/** GC-15: round paperclip button between the text box and the send / record button. */
export function AttachmentButton({
  onPress,
  color,
  iconColor,
  busy = false,
  disabled = false,
  disabledReason,
  testID = "composer-attach-button",
}: AttachmentButtonProps) {
  const inactive = disabled || busy;
  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={t("composer.attachA11y")}
      accessibilityHint={disabled ? disabledReason : undefined}
      accessibilityState={{ disabled: inactive, busy }}
      disabled={inactive}
      onPress={inactive ? undefined : onPress}
      hitSlop={6}
      style={[styles.button, { backgroundColor: color }, disabled && styles.disabled]}
    >
      {busy ? (
        <ActivityIndicator size="small" color={iconColor} />
      ) : (
        <MaterialIcons name="attach-file" size={22} color={iconColor} style={styles.clip} />
      )}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  button: {
    width: ATTACHMENT_BUTTON_SIZE,
    height: ATTACHMENT_BUTTON_SIZE,
    borderRadius: ATTACHMENT_BUTTON_SIZE / 2,
    alignItems: "center",
    justifyContent: "center",
  },
  clip: { transform: [{ rotate: "45deg" }] },
  disabled: { opacity: 0.4 },
});
