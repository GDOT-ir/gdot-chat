/**
 * Phase 3 round 4 — Settings entry for server profiles: shows the server in use and opens the list.
 */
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
  const router = useRouter();
  const isDark = (useColorScheme() ?? "light") === "dark";
  const p = activeProfile();
  return (
    <ScalePressable
      testID="settings-servers-card"
      accessibilityRole="button"
      onPress={() => router.push("/servers" as Href)}
      style={[styles.card, { backgroundColor: isDark ? "#122033" : "#EFF6FF", borderColor: isDark ? "#23344E" : "#DBEAFE" }]}
    >
      <View style={styles.header}>
        <MaterialIcons name="dns" size={24} color="#2563EB" />
        <View style={styles.copy}>
          <ThemedText type="defaultSemiBold">Servers</ThemedText>
          <ThemedText testID="settings-servers-active" lightColor="#64748B" darkColor="#AAB4C3" style={styles.subtitle}>
            {p.displayName} · {trustLabel(p)}
          </ThemedText>
        </View>
        <MaterialIcons name="chevron-right" size={22} color="#94A3B8" />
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
