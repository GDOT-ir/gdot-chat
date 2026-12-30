import MaterialIcons from "@expo/vector-icons/MaterialIcons";
import { useRouter } from "expo-router";
import React from "react";
import { StyleSheet, View } from "react-native";

import { ThemedText } from "@/components/themed-text";
import { ScalePressable } from "@/components/ui/scale-pressable";
import { useColors } from "@/stores/theme-store";

import { t } from "@/lib/i18n";
export function AboutLegalCard() {
  const colors = useColors();
  const router = useRouter();

  return (
    <ScalePressable
      testID="settings-about-legal-card"
      accessibilityRole="button"
      accessibilityLabel={t("legal.aboutAndLegal")}
      onPress={() => router.push("/about" as never)}
      style={[
        styles.card,
        {
          backgroundColor: colors.surfaceElevated,
          borderColor: colors.surfaceBorder,
        },
      ]}
    >
      <View style={styles.row}>
        <MaterialIcons name="info-outline" size={24} color={colors.tint} />
        <View style={styles.copy}>
          <ThemedText type="defaultSemiBold">{t("about.cardTitle")}</ThemedText>
          <ThemedText
            lightColor={colors.textMuted}
            darkColor={colors.textMuted}
            style={styles.subtitle}
          >
            {t("about.cardSub")}
          </ThemedText>
        </View>
        <MaterialIcons name="chevron-right" size={22} color={colors.textMuted} />
      </View>
    </ScalePressable>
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
  },
});
