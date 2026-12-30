import { useCallback, useMemo, useState } from "react";
import type { AppColorScheme } from "@/constants/theme";
import { useColors } from "@/stores/theme-store";
import MaterialIcons from "@expo/vector-icons/MaterialIcons";
import { StyleSheet, View } from "react-native";
import { useFocusEffect } from "expo-router";

import { ThemedText } from "@/components/themed-text";
import { formatStorageSize, measureAppStorage, type StorageUsage } from "@/lib/storage/app-storage-usage";

import { t } from "@/lib/i18n";
export function StorageSummaryCard() {
  const colors = useColors();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const [usage, setUsage] = useState<StorageUsage | null>(null);
  const [failed, setFailed] = useState(false);

  useFocusEffect(
    useCallback(() => {
      let alive = true;
      setFailed(false);
      void measureAppStorage()
        .then((next) => {
          if (alive) setUsage(next);
        })
        .catch(() => {
          if (alive) {
            setUsage(null);
            setFailed(true);
          }
        });
      return () => {
        alive = false;
      };
    }, []),
  );

  const checked = usage != null && !failed;
  const share = checked && usage.totalBytes > 0 ? usage.appBytes / usage.totalBytes : 0;
  const percent = checked ? Math.min(100, Math.max(0, Math.round(share * 100))) : null;
  const barWidth = checked ? Math.min(100, Math.max(0, share * 100)) : 0;

  return (
    <View
      testID="settings-storage-summary-card"
      style={[
        styles.card,
        {
          backgroundColor: colors.infoSurface,
          borderColor: colors.infoBorder,
        },
      ]}
    >
      <View style={styles.header}>
        <View style={styles.iconWrap}>
          <MaterialIcons name="cloud-done" size={24} color={colors.tint} />
        </View>
        <View style={styles.copy}>
          <ThemedText type="defaultSemiBold" style={styles.title}>
            {t("storage.title")}
          </ThemedText>
          <ThemedText
            style={styles.subtitle}
            lightColor={colors.textMuted}
            darkColor={colors.textMuted}
          >
            {t("storage.subtitle")}
          </ThemedText>
        </View>
        <ThemedText
          testID="settings-storage-percent"
          type="defaultSemiBold"
          style={styles.percent}
          lightColor={colors.tint}
          darkColor={colors.tint}
        >
          {percent == null ? (failed ? t("common.notChecked") : "…") : percent + "%"}
        </ThemedText>
      </View>

      <View
        style={[
          styles.track,
          { backgroundColor: colors.surfaceBorder },
        ]}
      >
        <View style={[styles.progress, { width: (barWidth + "%") as never }]} />
      </View>

      <View style={styles.footer}>
        <ThemedText
          testID="settings-storage-used"
          style={styles.footerText}
          lightColor={colors.textMuted}
          darkColor={colors.textMuted}
        >
          {checked ? t("storage.usedByApp", { size: formatStorageSize(usage.appBytes) }) : failed ? t("common.notChecked") : t("updates.checking")}
        </ThemedText>
        <ThemedText
          testID="settings-storage-free"
          style={styles.footerText}
          lightColor={colors.textMuted}
          darkColor={colors.textMuted}
        >
          {checked ? t("storage.freeOf", { free: formatStorageSize(usage.freeBytes), total: formatStorageSize(usage.totalBytes) }) : failed ? t("common.notChecked") : ""}
        </ThemedText>
      </View>
    </View>
  );
}

const createStyles = (colors: AppColorScheme) => StyleSheet.create({
  card: {
    borderWidth: 1,
    borderRadius: 18,
    padding: 18,
    gap: 16,
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
  },
  iconWrap: {
    width: 48,
    height: 48,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: 18,
    backgroundColor: colors.surfaceElevated,
  },
  copy: {
    flex: 1,
    minWidth: 0,
    gap: 3,
  },
  title: {
    fontSize: 16,
  },
  subtitle: {
    fontSize: 13,
    lineHeight: 18,
  },
  percent: {
    fontSize: 18,
  },
  track: {
    height: 8,
    overflow: "hidden",
    borderRadius: 999,
  },
  progress: {
    height: "100%",
    borderRadius: 999,
    backgroundColor: colors.tint,
  },
  footer: {
    flexDirection: "row",
    justifyContent: "space-between",
    gap: 8,
  },
  footerText: {
    fontSize: 12,
    flexShrink: 1,
  },
});
