/** Opaque cover shown while the app is not in the foreground, so the app switcher preview shows no chats. */
import React from "react";
import { StyleSheet, View } from "react-native";

import { ThemedText } from "@/components/themed-text";
import { useColors } from "@/stores/theme-store";

import { t } from "@/lib/i18n";
export function PrivacyCover() {
  const colors = useColors();
  return (
    <View
      testID="privacy-cover"
      pointerEvents="none"
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={[StyleSheet.absoluteFill, styles.cover, { backgroundColor: colors.background }]}
    >
      <ThemedText type="subtitle">{t("privacyCover.appName")}</ThemedText>
    </View>
  );
}

const styles = StyleSheet.create({
  cover: { alignItems: "center", justifyContent: "center", zIndex: 9999, elevation: 9999 },
});
