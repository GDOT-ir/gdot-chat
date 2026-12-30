import React, { useMemo } from "react";
import { ActivityIndicator, StyleSheet, Switch, View } from "react-native";

import { ThemedText } from "@/components/themed-text";
import { ScalePressable } from "@/components/ui/scale-pressable";
import type { AppColorScheme } from "@/constants/theme";
import { useOwnProfilePhoto } from "@/hooks/use-profile-photo";
import { t } from "@/lib/i18n";
import type { ProfileVisibility } from "@/lib/protocol/profile-payload";
import { useColors } from "@/stores/theme-store";

type VisibilityLabelKey =
  | "privacy.profileVisibilityNobody"
  | "privacy.profileVisibilityChats"
  | "privacy.profileVisibilityChatsAndGroups"
  | "privacy.profileVisibilityChatsGroupsRequests";

const VISIBILITY_OPTIONS: { value: ProfileVisibility; labelKey: VisibilityLabelKey }[] = [
  { value: "nobody", labelKey: "privacy.profileVisibilityNobody" },
  { value: "chats", labelKey: "privacy.profileVisibilityChats" },
  { value: "chats_and_groups", labelKey: "privacy.profileVisibilityChatsAndGroups" },
  { value: "chats_groups_requests", labelKey: "privacy.profileVisibilityChatsGroupsRequests" },
];

export function ProfilePrivacyCard() {
  const colors = useColors();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const { visibility, shareName, busy, error, setVisibility, setShareName } = useOwnProfilePhoto();

  return (
    <View testID="profile-privacy-card" style={styles.card}>
      <View style={styles.headerRow}>
        <View style={styles.headerCopy}>
          <ThemedText type="defaultSemiBold">{t("privacy.profileVisibilityTitle")}</ThemedText>
          <ThemedText style={styles.muted}>{t("privacy.profileVisibilitySub")}</ThemedText>
        </View>
        {busy ? <ActivityIndicator size="small" color={colors.tint} /> : null}
      </View>

      <View style={styles.optionsList}>
        {VISIBILITY_OPTIONS.map((opt) => {
          const selected = visibility === opt.value;
          return (
            <ScalePressable
              key={opt.value}
              testID={`privacy-profile-visibility-${opt.value}`}
              accessibilityRole="radio"
              accessibilityState={{ checked: selected }}
              disabled={busy}
              onPress={() => void setVisibility(opt.value)}
              style={[styles.optionBtn, selected && styles.optionBtnSelected]}
              contentStyle={styles.optionContent}
            >
              <View style={[styles.radioOuter, selected && styles.radioOuterSelected]}>
                {selected ? <View style={styles.radioInner} /> : null}
              </View>
              <ThemedText style={styles.optionLabel}>{t(opt.labelKey)}</ThemedText>
            </ScalePressable>
          );
        })}
      </View>

      <ThemedText style={styles.hint}>{t("privacy.profileVisibilityNarrowingHint")}</ThemedText>

      <View style={styles.divider} />

      <View style={styles.switchRow}>
        <View style={styles.headerCopy}>
          <ThemedText type="defaultSemiBold">{t("privacy.shareNameTitle")}</ThemedText>
          <ThemedText style={styles.muted}>{t("privacy.shareNameSub")}</ThemedText>
        </View>
        <Switch
          testID="privacy-share-name-toggle"
          value={shareName}
          disabled={busy}
          onValueChange={(enabled) => void setShareName(enabled)}
          trackColor={{ false: colors.switchTrackOff, true: colors.tintMuted }}
          thumbColor={shareName ? colors.tint : colors.switchThumbOff}
        />
      </View>

      {error ? (
        <ThemedText testID="profile-privacy-error" style={styles.error}>
          {error}
        </ThemedText>
      ) : null}
    </View>
  );
}

const createStyles = (colors: AppColorScheme) =>
  StyleSheet.create({
    card: {
      borderWidth: 1,
      borderRadius: 14,
      padding: 14,
      gap: 12,
      backgroundColor: colors.surfaceElevated,
      borderColor: colors.surfaceBorder,
    },
    headerRow: {
      flexDirection: "row",
      alignItems: "center",
      gap: 12,
    },
    headerCopy: {
      flex: 1,
      minWidth: 0,
      gap: 4,
    },
    muted: {
      color: colors.textMuted,
      fontSize: 13,
      lineHeight: 18,
    },
    hint: {
      color: colors.textMuted,
      fontSize: 12,
      lineHeight: 17,
    },
    optionsList: {
      gap: 8,
    },
    optionBtn: {
      borderWidth: 1,
      borderRadius: 10,
      borderColor: colors.surfaceBorder,
      backgroundColor: colors.background,
    },
    optionBtnSelected: {
      borderColor: colors.tint,
    },
    optionContent: {
      flexDirection: "row",
      alignItems: "center",
      gap: 10,
      paddingVertical: 10,
      paddingHorizontal: 12,
    },
    radioOuter: {
      width: 18,
      height: 18,
      borderRadius: 9,
      borderWidth: 2,
      borderColor: colors.textMuted,
      alignItems: "center",
      justifyContent: "center",
    },
    radioOuterSelected: {
      borderColor: colors.tint,
    },
    radioInner: {
      width: 9,
      height: 9,
      borderRadius: 5,
      backgroundColor: colors.tint,
    },
    optionLabel: {
      flex: 1,
      fontSize: 14,
    },
    divider: {
      height: 1,
      backgroundColor: colors.surfaceBorder,
    },
    switchRow: {
      flexDirection: "row",
      alignItems: "center",
      gap: 12,
    },
    error: {
      color: colors.error,
      fontSize: 13,
    },
  });
