import { NO_SHADOW, useLighterMode } from "@/lib/ui/lighter-mode";
import type { AppColorScheme } from "@/constants/theme";
import React, { useMemo } from "react";
import { Pressable, StyleSheet } from "react-native";

import { ThemedText } from "@/components/themed-text";
import { RECORD_HINT_TEXT } from "@/stores/input-store";
import { useColors } from "@/stores/theme-store";

/** GC-15: one-time hint above the record button; tap (or any use of the button) dismisses it. */
export function RecordModeHint({ onDismiss, testID = "composer-record-hint" }: { onDismiss: () => void; testID?: string }) {
  const { lighterInterface } = useLighterMode();
  const colors = useColors();
  const styles = useMemo(() => createStyles(colors), [colors]);
  return (
    <Pressable
      testID={testID}
      accessibilityRole="text"
      accessibilityLabel={RECORD_HINT_TEXT}
      onPress={onDismiss}
      style={[styles.pill, { backgroundColor: colors.surfaceElevated, borderColor: colors.surfaceBorder }, lighterInterface && NO_SHADOW]}
    >
      <ThemedText style={[styles.text, { color: colors.text }]}>{RECORD_HINT_TEXT}</ThemedText>
    </Pressable>
  );
}

const createStyles = (colors: AppColorScheme) => StyleSheet.create({
  pill: {
    position: "absolute",
    right: 0,
    bottom: 52,
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    shadowColor: colors.shadow,
    shadowOpacity: 0.12,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 3 },
    elevation: 4,
  },
  text: { fontSize: 13, fontWeight: "600" },
});
