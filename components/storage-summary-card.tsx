import { useMemo } from "react";
import type { AppColorScheme } from "@/constants/theme";
import { useColors } from "@/stores/theme-store";
import MaterialIcons from "@expo/vector-icons/MaterialIcons";
import { StyleSheet, View } from "react-native";

import { ThemedText } from "@/components/themed-text";
import { useColorScheme } from "@/hooks/use-color-scheme";

export function StorageSummaryCard() {
  const colors = useColors();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const colorScheme = useColorScheme() ?? "light";
  const isDark = colorScheme === "dark";

  return (
    <View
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
            Media storage
          </ThemedText>
          <ThemedText
            style={styles.subtitle}
            lightColor={colors.textMuted}
            darkColor={colors.textMuted}
          >
            Photos, videos, voice notes, APKs, and shared files
          </ThemedText>
        </View>
        <ThemedText
          type="defaultSemiBold"
          style={styles.percent}
          lightColor={colors.tint}
          darkColor={colors.tint}
        >
          25%
        </ThemedText>
      </View>

      <View
        style={[
          styles.track,
          { backgroundColor: colors.surfaceBorder },
        ]}
      >
        <View style={styles.progress} />
      </View>

      <View style={styles.footer}>
        <ThemedText
          style={styles.footerText}
          lightColor={colors.textMuted}
          darkColor={colors.textMuted}
        >
          12.4 GB used
        </ThemedText>
        <ThemedText
          style={styles.footerText}
          lightColor={colors.textMuted}
          darkColor={colors.textMuted}
        >
          29.6 GB free
        </ThemedText>
      </View>
    </View>
  );
}

const createStyles = (colors: AppColorScheme) => StyleSheet.create({
  card: {
    borderWidth: 1,
    borderRadius: 26,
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
    width: "42%",
    height: "100%",
    borderRadius: 999,
    backgroundColor: colors.tint,
  },
  footer: {
    flexDirection: "row",
    justifyContent: "space-between",
  },
  footerText: {
    fontSize: 12,
  },
});
