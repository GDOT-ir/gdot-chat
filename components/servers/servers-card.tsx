/**
 * Phase 3 round 4 — Settings entry for server profiles: shows the server in use and opens the list.
 */
import { useColors } from "@/stores/theme-store";
import MaterialIcons from "@expo/vector-icons/MaterialIcons";
import { type Href, useRouter } from "expo-router";
import React from "react";
import { StyleSheet, View } from "react-native";

import { ThemedText } from "@/components/themed-text";
import { ScalePressable } from "@/components/ui/scale-pressable";
import { useColorScheme } from "@/hooks/use-color-scheme";
import { activeProfile } from "@/lib/servers/active-profile";
import { trustLabel } from "@/lib/servers/server-ui-text";

export function ServersCard() {
  const colors = useColors();
  const router = useRouter();
  const isDark = (useColorScheme() ?? "light") === "dark";
  const p = activeProfile();
  return (
    <ScalePressable
      testID="settings-servers-card"
      accessibilityRole="button"
      onPress={() => router.push("/servers" as Href)}
      style={[styles.card, { backgroundColor: colors.infoSurface, borderColor: colors.infoBorder }]}
    >
      <View style={styles.header}>
        <MaterialIcons name="dns" size={24} color={colors.tint} />
        <View style={styles.copy}>
          <ThemedText type="defaultSemiBold">Servers</ThemedText>
          <ThemedText testID="settings-servers-active" style={[styles.subtitle, { color: colors.textMuted }]}>
            {p.displayName} · {trustLabel(p)}
          </ThemedText>
        </View>
        <MaterialIcons name="chevron-right" size={22} color={colors.textMuted} />
      </View>
    </ScalePressable>
  );
}

const styles = StyleSheet.create({
  card: { borderWidth: 1, borderRadius: 26, padding: 18 },
  header: { flexDirection: "row", alignItems: "center", gap: 12 },
  copy: { flex: 1, gap: 2 },
  subtitle: { fontSize: 14 },
});
