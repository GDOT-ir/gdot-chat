import React from "react";
import { StyleSheet, Switch, View } from "react-native";

import { ThemedText } from "@/components/themed-text";
import { t } from "@/lib/i18n";
import {
  isKeyboardLearningEnabled,
  KEYBOARD_LEARNING_TOGGLE_ID,
  useSettingsStore,
} from "@/stores/settings-store";
import { useColors } from "@/stores/theme-store";

export function KeyboardLearningCard() {
  const colors = useColors();
  const enabled = useSettingsStore((s) => isKeyboardLearningEnabled(s.toggles));
  const setToggle = useSettingsStore((s) => s.setToggle);

  return (
    <View
      testID="privacy-keyboard-learning-card"
      style={[
        styles.card,
        { backgroundColor: colors.surfaceElevated, borderColor: colors.surfaceBorder },
      ]}
    >
      <View style={styles.row}>
        <View style={styles.copy}>
          <ThemedText type="defaultSemiBold">{t("privacy.keyboardLearningTitle")}</ThemedText>
          <ThemedText style={{ color: colors.textMuted }}>
            {t("privacy.keyboardLearningSub")}
          </ThemedText>
        </View>
        <Switch
          testID="privacy-keyboard-learning-toggle"
          value={enabled}
          onValueChange={(next) => setToggle(KEYBOARD_LEARNING_TOGGLE_ID, next)}
          trackColor={{ false: colors.switchTrackOff, true: colors.tintMuted }}
          thumbColor={enabled ? colors.tint : colors.switchThumbOff}
        />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  card: { borderWidth: 1, borderRadius: 14, padding: 14 },
  row: { flexDirection: "row", alignItems: "center", gap: 12 },
  copy: { flex: 1, minWidth: 0, gap: 4 },
});
