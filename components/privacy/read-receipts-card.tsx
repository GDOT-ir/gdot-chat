import MaterialIcons from "@expo/vector-icons/MaterialIcons";
import React from "react";
import { StyleSheet, Switch, View } from "react-native";

import { ThemedText } from "@/components/themed-text";
import { READ_RECEIPTS_TOGGLE_ID, useSettingsStore } from "@/stores/settings-store";
import { useColors } from "@/stores/theme-store";

/**
 * Privacy toggle for 1:1 E2EE read receipts (N4-14).
 * Signal-style mutual opt-out: when disabled, you stop sending 1:1 read receipts
 * and stop displaying incoming 1:1 read receipts as seen.
 */
export function ReadReceiptsCard() {
  const colors = useColors();
  const enabled = useSettingsStore(
    (state) => state.toggles[READ_RECEIPTS_TOGGLE_ID] ?? true,
  );
  const setToggle = useSettingsStore((state) => state.setToggle);

  return (
    <View
      testID="settings-read-receipts-card"
      style={[
        styles.card,
        {
          backgroundColor: colors.surfaceElevated,
          borderColor: colors.surfaceBorder,
        },
      ]}
    >
      <View style={styles.row}>
        <MaterialIcons name="done-all" size={24} color={colors.tint} />
        <View style={styles.copy}>
          <ThemedText type="defaultSemiBold">Read receipts</ThemedText>
          <ThemedText
            testID="settings-read-receipts-subtitle"
            lightColor={colors.textMuted}
            darkColor={colors.textMuted}
            style={styles.subtitle}
          >
            {enabled
              ? "Send and see read receipts in 1:1 chats."
              : "Off. You won't send 1:1 read receipts or see when your contacts read your messages."}
          </ThemedText>
        </View>
        <Switch
          testID="settings-read-receipts-switch"
          accessibilityLabel="Read receipts"
          value={enabled}
          onValueChange={(next) => setToggle(READ_RECEIPTS_TOGGLE_ID, next)}
          trackColor={{ false: colors.surfaceBorder, true: colors.tint }}
          thumbColor={colors.onTint}
        />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    borderRadius: 18,
    borderWidth: 1,
    padding: 16,
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
  },
  copy: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  subtitle: {
    fontSize: 13,
    lineHeight: 18,
  },
});
