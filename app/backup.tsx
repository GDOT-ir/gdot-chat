/**
 * Phase 3 round 3 — Settings → Chat backup.
 *
 * An encrypted file with your chats, contacts and their safety settings, protected by a passphrase
 * only you know. It goes where you choose (share sheet, or kept in this app); the server never sees
 * it. Restoring needs this account (after recovery on a new phone, or here on this phone).
 */
import type { AppColorScheme } from "@/constants/theme";
import { useColors } from "@/stores/theme-store";
import { type Href, useRouter, useFocusEffect } from "expo-router";
import React, { useCallback, useState , useMemo } from "react";
import { Alert, ScrollView, StyleSheet, View } from "react-native";

import { ThemedText } from "@/components/themed-text";
import { ScalePressable } from "@/components/ui/scale-pressable";
import { backupDestinationIo, deleteBackupFile, listSavedBackups, type SavedBackup } from "@/lib/backup/backup-file-io";
import { formatBackupDate, formatBackupSize } from "@/lib/backup/backup-ui-text";
import { INTRANET_LOCAL_BACKUP_ONLY_TOGGLE_ID } from "@/lib/backup/backup-destinations";
import { useAppServices } from "@/lib/services/app-services-context";
import { useSettingsStore } from "@/stores/settings-store";
import { friendlyErrorMessage } from "@/lib/ui/friendly-error";

export default function BackupScreen() {
  const colors = useColors();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const router = useRouter();
  const services = useAppServices();
  const svc = services.backupService;
  // Subscribe so toggling local-only backups in Settings updates policy display immediately.
  useSettingsStore((s) => s.toggles[INTRANET_LOCAL_BACKUP_ONLY_TOGGLE_ID]);
  const shareCheck = services.backupDestinationPolicy.check("share");
  const [last, setLast] = useState<{ lastBackupAt: number | null; lastBackupBytes: number | null } | null>(null);
  const [saved, setSaved] = useState<SavedBackup[]>([]);

  const reload = useCallback(() => {
    void svc.status().then(setLast).catch(() => undefined);
    void listSavedBackups().then(setSaved).catch(() => undefined);
  }, [svc]);
  useFocusEffect(
    useCallback(() => {
      reload();
    }, [reload]),
  );

  const share = async (b: SavedBackup) => {
    const c = services.backupDestinationPolicy.check("share");
    if (!c.ok) {
      Alert.alert("Not allowed", c.reason);
      return;
    }
    try {
      await backupDestinationIo.share(b.uri, b.name);
    } catch (e) {
      Alert.alert("Could not share", friendlyErrorMessage(e, "Try again.", "backup"));
    }
  };

  const remove = (b: SavedBackup) => {
    Alert.alert("Delete this backup?", "The file kept in this app is deleted. Copies you shared elsewhere are not affected.", [
      { text: "Cancel", style: "cancel" },
      {
        text: "Delete",
        style: "destructive",
        onPress: () => void deleteBackupFile(b.uri).then(reload),
      },
    ]);
  };

  return (
    <ScrollView contentContainerStyle={styles.content} testID="backup-screen">
      <ThemedText type="subtitle">Chat backup</ThemedText>
      <ThemedText style={styles.muted}>
        A backup is one encrypted file with your chats, media you choose, contacts and their safety settings. It is locked with a password only you know. Disappearing messages are never included.
      </ThemedText>
      <ThemedText testID="backup-last" style={styles.muted}>
        {last?.lastBackupAt ? "Last backup: " + formatBackupDate(last.lastBackupAt) + (last.lastBackupBytes ? " · " + formatBackupSize(last.lastBackupBytes) : "") : "No backup made on this phone yet."}
      </ThemedText>

      {!shareCheck.ok ? (
        <ThemedText testID="backup-local-only-notice" style={styles.muted}>
          {shareCheck.reason}
        </ThemedText>
      ) : null}

      <ScalePressable testID="backup-create" accessibilityRole="button" style={[styles.button, styles.primary]} contentStyle={{ alignItems: "center" }} onPress={() => router.push("/backup-create" as Href)}>
        <ThemedText style={styles.primaryText}>Create a backup</ThemedText>
      </ScalePressable>
      <ScalePressable testID="backup-restore" accessibilityRole="button" style={styles.button} contentStyle={{ alignItems: "center" }} onPress={() => router.push("/backup-restore" as Href)}>
        <ThemedText style={styles.buttonText}>Restore from a backup</ThemedText>
      </ScalePressable>

      {saved.length > 0 ? (
        <View style={styles.section}>
          <ThemedText type="defaultSemiBold">Kept in this app</ThemedText>
          {saved.map((b) => (
            <View key={b.uri} style={styles.savedRow} testID="backup-saved-row">
              <View style={styles.savedText}>
                <ThemedText numberOfLines={1}>{b.name}</ThemedText>
                <ThemedText style={styles.muted}>{formatBackupSize(b.size)}</ThemedText>
              </View>
              {services.backupDestinationPolicy.allowedDestinations().includes("share") ? (
                <ScalePressable testID="backup-saved-share" accessibilityRole="button" style={styles.small} onPress={() => void share(b)}>
                  <ThemedText style={styles.buttonText}>Share</ThemedText>
                </ScalePressable>
              ) : null}
              <ScalePressable testID="backup-saved-delete" accessibilityRole="button" style={styles.small} onPress={() => remove(b)}>
                <ThemedText style={styles.danger}>Delete</ThemedText>
              </ScalePressable>
            </View>
          ))}
          <ThemedText style={styles.muted}>A backup kept only in this app is lost with this phone. Share a copy somewhere safe too.</ThemedText>
        </View>
      ) : null}
    </ScrollView>
  );
}

const createStyles = (colors: AppColorScheme) => StyleSheet.create({
  content: { padding: 20, gap: 14 },
  muted: { opacity: 0.7, fontSize: 14 },
  section: { gap: 10, marginTop: 10 },
  button: { borderWidth: 1, borderColor: colors.surfaceBorder, borderRadius: 14, paddingVertical: 14, alignItems: "center" },
  primary: { backgroundColor: colors.tint, borderColor: colors.tint },
  primaryText: { color: colors.onTint, fontWeight: "600" },
  buttonText: { fontWeight: "600" },
  danger: { color: colors.error, fontWeight: "600" },
  savedRow: { flexDirection: "row", alignItems: "center", gap: 8 },
  savedText: { flex: 1 },
  small: { paddingHorizontal: 10, paddingVertical: 8, borderRadius: 10, borderWidth: 1, borderColor: colors.surfaceBorder },
});
