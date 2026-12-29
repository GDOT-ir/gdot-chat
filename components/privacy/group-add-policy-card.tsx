import MaterialIcons from "@expo/vector-icons/MaterialIcons";
import React from "react";
import { StyleSheet, Switch, View } from "react-native";

import { ThemedText } from "@/components/themed-text";
import { ScalePressable } from "@/components/ui/scale-pressable";
import { type GroupAddPolicy, useSettingsStore } from "@/stores/settings-store";
import { useColors } from "@/stores/theme-store";

const POLICY_OPTIONS: { id: GroupAddPolicy; label: string; hint: string }[] = [
  {
    id: "everyone",
    label: "Everyone",
    hint: "Strangers' groups go to Requests until you accept.",
  },
  {
    id: "contacts",
    label: "Contacts only",
    hint: "Auto-leave groups created by people you haven't accepted.",
  },
  {
    id: "nobody",
    label: "Nobody",
    hint: "Auto-leave any new group someone else adds you to.",
  },
];

/**
 * FEAT-29 Option 3: "Who can add me to groups" privacy setting (plus optional auto-block).
 */
export function GroupAddPolicyCard() {
  const colors = useColors();
  const policy = useSettingsStore((s) => s.groupAddPolicy);
  const autoBlock = useSettingsStore((s) => s.autoBlockDisallowedGroupAdder);
  const setPolicy = useSettingsStore((s) => s.setGroupAddPolicy);
  const setAutoBlock = useSettingsStore((s) => s.setAutoBlockDisallowedGroupAdder);

  return (
    <View
      testID="settings-group-add-policy-card"
      style={[
        styles.card,
        {
          backgroundColor: colors.surfaceElevated,
          borderColor: colors.surfaceBorder,
        },
      ]}
    >
      <View style={styles.header}>
        <MaterialIcons name="group-add" size={24} color={colors.tint} />
        <View style={styles.copy}>
          <ThemedText type="defaultSemiBold">Who can add me to groups</ThemedText>
          <ThemedText
            lightColor={colors.textMuted}
            darkColor={colors.textMuted}
            style={styles.subtitle}
          >
            Control how new group invites from other users are handled on this device.
          </ThemedText>
        </View>
      </View>

      <View style={styles.options}>
        {POLICY_OPTIONS.map((opt) => {
          const selected = policy === opt.id;
          return (
            <ScalePressable
              key={opt.id}
              testID={`settings-group-add-policy-${opt.id}`}
              accessibilityRole="radio"
              accessibilityState={{ checked: selected }}
              onPress={() => setPolicy(opt.id)}
              style={[
                styles.option,
                {
                  borderColor: selected ? colors.tint : colors.surfaceBorder,
                  backgroundColor: selected ? colors.backgroundSecondary : colors.background,
                },
              ]}
              contentStyle={styles.optionContent}
            >
              <View style={styles.optionCopy}>
                <ThemedText
                  type="defaultSemiBold"
                  style={{ color: selected ? colors.tint : colors.text }}
                  lightColor={selected ? colors.tint : colors.text}
                  darkColor={selected ? colors.tint : colors.text}
                >
                  {opt.label}
                </ThemedText>
                <ThemedText
                  style={styles.optionHint}
                  lightColor={colors.textMuted}
                  darkColor={colors.textMuted}
                >
                  {opt.hint}
                </ThemedText>
              </View>
              <MaterialIcons
                name={selected ? "radio-button-checked" : "radio-button-unchecked"}
                size={20}
                color={selected ? colors.tint : colors.textMuted}
              />
            </ScalePressable>
          );
        })}
      </View>

      {policy !== "everyone" ? (
        <View style={[styles.toggleRow, { borderTopColor: colors.surfaceBorder }]}>
          <View style={styles.copy}>
            <ThemedText type="defaultSemiBold" style={styles.toggleTitle}>
              Also block disallowed adders
            </ThemedText>
            <ThemedText
              style={styles.subtitle}
              lightColor={colors.textMuted}
              darkColor={colors.textMuted}
            >
              Block the sender automatically when this device auto-leaves a group.
            </ThemedText>
          </View>
          <Switch
            testID="settings-group-add-autoblock-switch"
            accessibilityLabel="Also block disallowed adders"
            value={autoBlock}
            onValueChange={setAutoBlock}
            trackColor={{ false: colors.surfaceBorder, true: colors.tint }}
            thumbColor={colors.onTint}
          />
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    borderRadius: 18,
    borderWidth: 1,
    padding: 16,
    gap: 12,
  },
  header: {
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
  options: {
    gap: 8,
  },
  option: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    padding: 12,
    borderRadius: 12,
    borderWidth: 1,
  },
  optionContent: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    minWidth: 0,
  },
  optionCopy: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  optionHint: {
    fontSize: 12,
    lineHeight: 16,
  },
  toggleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    borderTopWidth: 1,
    paddingTop: 12,
  },
  toggleTitle: {
    fontSize: 14,
  },
});
