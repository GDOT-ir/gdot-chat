/**
 * Settings -> Language: choose System default, English, or Persian (فارسی).
 * Synchronizes I18nManager RTL direction and shows a plain restart notice when direction changes.
 */
import React, { useMemo, useState } from "react";
import { ScrollView, StyleSheet, View } from "react-native";

import { ThemedText } from "@/components/themed-text";
import { ScalePressable } from "@/components/ui/scale-pressable";
import type { AppColorScheme } from "@/constants/theme";
import {
  resolveLocale,
  syncRtlDirection,
  useI18n,
  type LanguagePreference,
} from "@/lib/i18n";
import { FA_LOCALE_COMPLETE } from "@/locales/fa";
import { useSettingsStore } from "@/stores/settings-store";
import { useColors } from "@/stores/theme-store";

const OPTIONS = [
  { id: "system", labelKey: "language.system", subtitleKey: "language.systemSub" },
  { id: "en", labelKey: "language.english", subtitleKey: "language.englishSub" },
  { id: "fa", labelKey: "language.persian", subtitleKey: "language.persianSub" },
] as const;

export default function LanguageScreen() {
  const colors = useColors();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const { t } = useI18n();
  const preference = useSettingsStore((s) => s.languagePreference);
  const setPreference = useSettingsStore((s) => s.setLanguagePreference);
  const [restartNeeded, setRestartNeeded] = useState(false);

  const onSelect = (next: LanguagePreference) => {
    setPreference(next);
    const { needsRestart } = syncRtlDirection(resolveLocale(next));
    setRestartNeeded(needsRestart);
  };

  const resolved = resolveLocale(preference);

  return (
    <ScrollView contentContainerStyle={styles.container} testID="language-screen">
      <ThemedText style={styles.sub}>{t("language.intro")}</ThemedText>
      <View style={styles.list}>
        {OPTIONS.map((option) => {
          const selected = option.id === preference;
          const label = t(option.labelKey);
          return (
            <ScalePressable
              key={option.id}
              testID={"language-option-" + option.id}
              accessibilityRole="radio"
              accessibilityState={{ selected }}
              accessibilityLabel={label}
              onPress={() => onSelect(option.id)}
              style={[styles.option, selected && styles.optionSelected]}
              contentStyle={styles.optionContent}
            >
              <View style={styles.optionText}>
                <ThemedText type="defaultSemiBold">{label}</ThemedText>
                <ThemedText style={styles.sub}>{t(option.subtitleKey)}</ThemedText>
              </View>
              <View style={[styles.radio, selected && styles.radioSelected]}>
                {selected ? <View style={styles.radioDot} /> : null}
              </View>
            </ScalePressable>
          );
        })}
      </View>

      {restartNeeded ? (
        <View style={styles.notice} testID="language-restart-notice">
          <ThemedText type="defaultSemiBold">{t("language.restartTitle")}</ThemedText>
          <ThemedText style={styles.sub}>{t("language.restartBody")}</ThemedText>
        </View>
      ) : null}

      {resolved === "fa" && !FA_LOCALE_COMPLETE ? (
        <View style={styles.notice} testID="language-fa-pending-notice">
          <ThemedText style={styles.sub}>{t("language.faPendingNote")}</ThemedText>
        </View>
      ) : null}
    </ScrollView>
  );
}

const createStyles = (colors: AppColorScheme) =>
  StyleSheet.create({
    container: { padding: 20, gap: 16 },
    sub: { color: colors.textMuted },
    list: { gap: 10 },
    option: {
      borderRadius: 14,
      borderWidth: 1,
      borderColor: colors.surfaceBorder,
      backgroundColor: colors.surfaceElevated,
    },
    optionContent: {
      flexDirection: "row",
      alignItems: "center",
      gap: 12,
      padding: 14,
    },
    optionSelected: { borderColor: colors.tint, borderWidth: 2 },
    optionText: { flex: 1, gap: 2 },
    radio: {
      width: 22,
      height: 22,
      borderRadius: 11,
      borderWidth: 2,
      borderColor: colors.textMuted,
      alignItems: "center",
      justifyContent: "center",
    },
    radioSelected: { borderColor: colors.tint },
    radioDot: { width: 10, height: 10, borderRadius: 5, backgroundColor: colors.tint },
    notice: {
      borderRadius: 12,
      borderWidth: 1,
      borderColor: colors.infoBorder,
      backgroundColor: colors.infoSurface,
      padding: 14,
      gap: 4,
    },
  });
