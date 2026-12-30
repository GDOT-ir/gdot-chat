/**
 * Auto-download media: Wi-Fi only (default), Wi-Fi and mobile data, or never.
 * Applies to accepted contacts and accepted groups only. Manual tap-to-download always works.
 */
import type { AppColorScheme } from "@/constants/theme";
import React, { useMemo } from "react";
import { ScrollView, StyleSheet, View } from "react-native";

import { ThemedText } from "@/components/themed-text";
import { ScalePressable } from "@/components/ui/scale-pressable";
import { AUTO_DOWNLOAD_LABELS } from "@/lib/media/auto-download-policy";
import { useMediaStore, type AutoDownloadPolicy } from "@/stores/media-store";
import { useColors } from "@/stores/theme-store";

import { t } from "@/lib/i18n";
const OPTIONS: { id: AutoDownloadPolicy; subtitle: string }[] = [
  { id: "wifi", subtitle: t("autoDownload.wifiSub") },
  { id: "always", subtitle: t("autoDownload.alwaysSub") },
  { id: "never", subtitle: t("autoDownload.neverSub") },
];

export default function AutoDownloadScreen() {
  const colors = useColors();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const policy = useMediaStore((s) => s.autoDownloadPolicy);
  const setPolicy = useMediaStore((s) => s.setAutoDownloadPolicy);

  return (
    <ScrollView contentContainerStyle={styles.container} testID="auto-download-screen">
      <ThemedText style={styles.sub}>
        {t("autoDownload.intro")}
      </ThemedText>
      <View accessibilityRole="radiogroup" style={styles.list}>
        {OPTIONS.map((option) => {
          const selected = option.id === policy;
          return (
            <ScalePressable
              key={option.id}
              testID={"auto-download-" + option.id}
              accessibilityRole="radio"
              accessibilityState={{ selected }}
              accessibilityLabel={AUTO_DOWNLOAD_LABELS[option.id]}
              onPress={() => setPolicy(option.id)}
              style={[styles.option, selected && styles.optionSelected]}
              contentStyle={styles.optionContent}
            >
              <View style={styles.optionText}>
                <ThemedText type="defaultSemiBold">{AUTO_DOWNLOAD_LABELS[option.id]}</ThemedText>
                <ThemedText style={styles.sub}>{option.subtitle}</ThemedText>
              </View>
              <View style={[styles.radio, selected && styles.radioSelected]}>
                {selected ? <View style={styles.radioDot} /> : null}
              </View>
            </ScalePressable>
          );
        })}
      </View>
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
  });
