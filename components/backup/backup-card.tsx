/**
 * Phase 3 round 3 — Settings entry for encrypted chat backups. Shows when the last backup was
 * made and opens the backup screen.
 */
import MaterialIcons from "@expo/vector-icons/MaterialIcons";
import { type Href, useRouter } from "expo-router";
import React, { useCallback, useState } from "react";
import { StyleSheet, View } from "react-native";
import { useFocusEffect } from "@react-navigation/native";

import { ThemedText } from "@/components/themed-text";
import { ScalePressable } from "@/components/ui/scale-pressable";
import { useColorScheme } from "@/hooks/use-color-scheme";
import { formatBackupDate } from "@/lib/backup/backup-ui-text";
import { useAppServices } from "@/lib/services/app-services-context";

export function BackupCard() {
  const router = useRouter();
  const services = useAppServices();
  const isDark = (useColorScheme() ?? "light") === "dark";
  const [last, setLast] = useState<number | null>(null);

  useFocusEffect(
    useCallback(() => {
      let alive = true;
      // Settings must always render, even if the backup service is not ready.
      Promise.resolve()
        .then(() => services.backupService.status())
        .then((s) => alive && setLast(s.lastBackupAt))
        .catch(() => undefined);
      return () => {
        alive = false;
      };
    }, [services]),
  );

  return (
    <ScalePressable
      testID="settings-backup-card"
      accessibilityRole="button"
      onPress={() => router.push("/backup" as Href)}
      style={[styles.card, { backgroundColor: isDark ? "#122033" : "#EFF6FF", borderColor: isDark ? "#23344E" : "#DBEAFE" }]}
    >
      <View style={styles.header}>
        <MaterialIcons name="backup" size={24} color="#2563EB" />
        <View style={styles.copy}>
          <ThemedText type="defaultSemiBold">Chat backup</ThemedText>
          <ThemedText testID="settings-backup-last" lightColor="#64748B" darkColor="#AAB4C3" style={styles.subtitle}>
            {last ? "Last backup: " + formatBackupDate(last) : "No backup yet. Make an encrypted backup file of your chats."}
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
