/**
 * Phase 3 round 3 — restore chats from an encrypted backup file.
 *
 * Shown from the backup hub, and right after account recovery (?fresh=1). Steps: choose a file
 * (a backup kept in this app, or one picked from the phone), app PIN, backup passphrase,
 * "also restore settings" (on by default after recovery). Everything is checked first; if
 * anything fails, nothing is changed and an interrupted restore is rolled back automatically.
 * After a wrong passphrase a growing wait is shown.
 */
import type { AppColorScheme } from "@/constants/theme";
import { useColors } from "@/stores/theme-store";
import { activateKeepAwakeAsync, deactivateKeepAwake } from "expo-keep-awake";
import { type Href, useLocalSearchParams, useRouter, useFocusEffect, usePreventRemove } from "expo-router";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Alert, ScrollView, StyleSheet, Switch, View } from "react-native";
import { useStore } from "zustand";

import { ThemedText } from "@/components/themed-text";
import { TextInput } from "@/components/ui/activity-text-input";
import { ScalePressable } from "@/components/ui/scale-pressable";
import { deleteBackupFile, listSavedBackups, pickBackupFile, type SavedBackup } from "@/lib/backup/backup-file-io";
import type { RestoreReport } from "@/lib/backup/backup-importer";
import { formatBackupDate, formatBackupSize } from "@/lib/backup/backup-ui-text";
import { HistoryKeepAwake } from "@/lib/history/keep-awake";
import { useAppServices } from "@/lib/services/app-services-context";
import { friendlyErrorMessage } from "@/lib/ui/friendly-error";

type Chosen = { uri: string; name: string; size: number; created: number | null; picked: boolean };

const ERROR_TEXT: Record<string, string> = {
  WRONG_PASSPHRASE: "Wrong password, or the file was changed.",
  NOT_A_BACKUP: "This is not a gdot backup file.",
  UNSUPPORTED_VERSION: "This backup was made by a newer version of the app. Update the app first.",
  BAD_PARAMS: "This backup file has unsafe settings and was refused.",
  CORRUPT: "The backup file is damaged. Nothing was changed.",
  TRUNCATED: "The backup file is incomplete (cut off). Nothing was changed.",
  WRONG_ACCOUNT: "This backup belongs to a different account.",
  WRONG_SERVER: "This backup belongs to an account on another server. Switch to that server to restore it.",
  NO_SERVER_ID: "The app has not reached this server yet. Connect once, then try again.",
  BUSY: "Another copy or backup is running. Try again when it is done.",
  NO_SPACE: "Not enough free space on this phone.",
  RATE_LIMITED: "Too many wrong tries. Wait a little and try again.",
};

export default function BackupRestoreScreen() {
  const colors = useColors();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const router = useRouter();
  const params = useLocalSearchParams<{ fresh?: string }>();
  const fresh = params.fresh === "1";
  const services = useAppServices();
  const svc = services.backupService;
  const ui = useStore(svc.ui);
  const [saved, setSaved] = useState<SavedBackup[]>([]);
  const [chosen, setChosen] = useState<Chosen | null>(null);
  const [pin, setPin] = useState("");
  const [pass, setPass] = useState("");
  const [withSettings, setWithSettings] = useState(fresh);
  const [busy, setBusy] = useState(false);
  const [report, setReport] = useState<RestoreReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [retryAt, setRetryAt] = useState<number | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const pickedRef = useRef<string | null>(null);

  useEffect(() => {
    svc.resetUi();
    void listSavedBackups().then(setSaved);
    void svc.retryAt().then(setRetryAt);
  }, [svc]);

  useEffect(() => {
    if (!retryAt || retryAt <= now) return;
    const t = setTimeout(() => setNow(Date.now()), 1000);
    return () => clearTimeout(t);
  }, [retryAt, now]);

  // A copy picked from the phone is deleted when the screen closes.
  useEffect(
    () => () => {
      if (pickedRef.current) void deleteBackupFile(pickedRef.current);
    },
    [],
  );

  const running = busy || ui.phase === "checking" || ui.phase === "restoring" || ui.phase === "rolling_back";
  const keepAwake = useMemo(() => new HistoryKeepAwake({ activateKeepAwakeAsync, deactivateKeepAwake }, "gdot-restore"), []);
  const [focused, setFocused] = useState(false);
  useFocusEffect(
    useCallback(() => {
      setFocused(true);
      return () => setFocused(false);
    }, []),
  );
  useEffect(() => {
    void keepAwake.set(running && focused);
  }, [running, focused, keepAwake]);
  useEffect(() => () => void keepAwake.set(false), [keepAwake]);

  usePreventRemove(running, () => {
    Alert.alert("Restore running", "Cancel the restore first. Nothing is changed if you cancel.", [
      { text: "Keep going", style: "cancel" },
      { text: "Cancel restore", style: "destructive", onPress: () => svc.cancel() },
    ]);
  });

  const choose = async (f: { uri: string; name: string; size: number }, picked: boolean) => {
    setError(null);
    if (pickedRef.current && pickedRef.current !== f.uri) void deleteBackupFile(pickedRef.current);
    pickedRef.current = picked ? f.uri : null;
    try {
      const meta = await svc.peek(f.uri);
      setChosen({ ...f, created: meta.created, picked });
    } catch (e) {
      const code = (e as { code?: string }).code;
      setChosen(null);
      setError((code && ERROR_TEXT[code]) || "This file cannot be opened as a backup.");
    }
  };

  const pick = async () => {
    try {
      const f = await pickBackupFile();
      if (f) await choose(f, true);
    } catch {
      setError("Could not open the file.");
    }
  };

  const waitMs = retryAt && retryAt > now ? retryAt - now : 0;
  const canStart = !!chosen && pin.length > 0 && pass.length > 0 && !running && waitMs === 0;

  const start = async () => {
    if (!chosen) return;
    setBusy(true);
    setError(null);
    try {
      const r = await svc.restore({ pin, passphrase: pass, uri: chosen.uri, restoreSettings: withSettings, freshInstall: fresh });
      setPin("");
      setPass("");
      setReport(r);
    } catch (e) {
      const code = (e as { code?: string }).code;
      const msg = e instanceof Error ? e.message : "";
      const shown = friendlyErrorMessage(e, "", "backup-restore");
      if (code !== "CANCELLED") setError((code && ERROR_TEXT[code]) || (/AUTH_FAILED|PIN_|wrong pin/i.test(msg) ? "Wrong PIN." : shown || "Restore failed. Nothing was changed."));
      setRetryAt(await svc.retryAt());
      setNow(Date.now());
    } finally {
      setBusy(false);
    }
  };

  const finish = () => {
    if (fresh) router.replace("/(tabs)/chats" as Href);
    else router.back();
  };

  if (report) {
    return (
      <ScrollView contentContainerStyle={styles.content} testID="backup-restore-report">
        <ThemedText type="subtitle">Chats restored</ThemedText>
        <ThemedText testID="backup-report-counts">
          {report.messages} messages in {report.chats} chats · {report.media} media files · {report.contactsRestored} contacts
        </ThemedText>
        {report.merged > 0 ? <ThemedText style={styles.muted}>{report.merged} messages were already on this phone and were kept once.</ThemedText> : null}
        {report.verifyAgain.length > 0 ? (
          <ThemedText testID="backup-report-verify-again">
            {report.verifyAgain.length} contact(s) were verified before. Verify them again when you can.
          </ThemedText>
        ) : null}
        {report.identityConflicts.length > 0 ? (
          <ThemedText testID="backup-report-conflicts" style={styles.error}>
            {report.identityConflicts.length} contact(s) have a different identity in the backup than on this phone. The one on this phone was kept — check the alert.
          </ThemedText>
        ) : null}
        {report.membershipsSkipped.length > 0 ? (
          <ThemedText testID="backup-report-groups-skipped" style={styles.muted}>
            Member lists of {report.membershipsSkipped.length} group(s) could not be checked and will be fetched again from the group.
          </ThemedText>
        ) : null}
        <ScalePressable testID="backup-restore-done" accessibilityRole="button" style={[styles.button, styles.primary]} contentStyle={{ alignItems: "center" }} onPress={finish}>
          <ThemedText style={styles.primaryText}>Done</ThemedText>
        </ScalePressable>
      </ScrollView>
    );
  }

  if (running) {
    return (
      <View style={styles.center} testID="backup-restore-progress">
        <ActivityIndicator />
        <ThemedText>
          {ui.phase === "restoring" ? "Restoring… " + ui.messages + " messages" : ui.phase === "rolling_back" ? "Undoing changes…" : "Checking the backup…"}
        </ThemedText>
        <ThemedText style={styles.muted}>Keep the app open. The screen stays on until it is done.</ThemedText>
        {ui.phase !== "rolling_back" ? (
          <ScalePressable testID="backup-restore-cancel" accessibilityRole="button" style={styles.button} contentStyle={{ alignItems: "center" }} onPress={() => svc.cancel()}>
            <ThemedText style={styles.buttonText}>Cancel</ThemedText>
          </ScalePressable>
        ) : null}
      </View>
    );
  }

  return (
    <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled" testID="backup-restore-form">
      <ThemedText type="subtitle">{fresh ? "Restore your chats?" : "Restore from a backup"}</ThemedText>
      {fresh ? <ThemedText style={styles.muted}>If you made a backup file before, you can bring your old chats back now. You can also skip this.</ThemedText> : null}

      <ThemedText type="defaultSemiBold">Backup file</ThemedText>
      {saved.map((s) => (
        <ScalePressable key={s.uri} testID="backup-restore-saved" accessibilityRole="radio" accessibilityState={{ selected: chosen?.uri === s.uri }} style={[styles.option, chosen?.uri === s.uri && styles.optionOn]} contentStyle={{ gap: 2 }} onPress={() => void choose(s, false)}>
          <ThemedText>{s.name}</ThemedText>
          <ThemedText style={styles.muted}>{formatBackupSize(s.size)}</ThemedText>
        </ScalePressable>
      ))}
      <ScalePressable testID="backup-restore-pick" accessibilityRole="button" style={styles.button} contentStyle={{ alignItems: "center" }} onPress={() => void pick()}>
        <ThemedText style={styles.buttonText}>Choose a file…</ThemedText>
      </ScalePressable>
      {chosen ? (
        <ThemedText testID="backup-restore-chosen">
          {chosen.name}
          {chosen.created ? " · made " + formatBackupDate(chosen.created) : ""}
        </ThemedText>
      ) : null}

      <ThemedText type="defaultSemiBold">App PIN</ThemedText>
      <TextInput testID="backup-restore-pin" value={pin} onChangeText={setPin} secureTextEntry placeholder="Your app PIN" style={styles.input} autoCapitalize="none" autoCorrect={false} />
      <ThemedText type="defaultSemiBold">Backup password</ThemedText>
      <TextInput testID="backup-restore-pass" value={pass} onChangeText={setPass} secureTextEntry placeholder="The password you chose for the backup" style={styles.input} autoCapitalize="none" autoCorrect={false} />

      <View style={styles.row}>
        <Switch testID="backup-restore-settings" value={withSettings} onValueChange={setWithSettings} />
        <ThemedText style={styles.rowText}>Also restore app settings (theme, chat options). Security settings are never turned off.</ThemedText>
      </View>

      {waitMs > 0 ? (
        <ThemedText testID="backup-restore-wait" style={styles.error}>
          Too many wrong tries. Try again in {Math.ceil(waitMs / 1000)} s.
        </ThemedText>
      ) : null}
      {error ? (
        <ThemedText testID="backup-restore-error" style={styles.error}>
          {error}
        </ThemedText>
      ) : null}

      <ScalePressable testID="backup-restore-start" accessibilityRole="button" accessibilityState={{ disabled: !canStart }} disabled={!canStart} style={[styles.button, styles.primary, !canStart && styles.disabled]} contentStyle={{ alignItems: "center" }} onPress={() => void start()}>
        <ThemedText style={styles.primaryText}>Restore</ThemedText>
      </ScalePressable>
      {fresh ? (
        <ScalePressable testID="backup-restore-skip" accessibilityRole="button" style={styles.button} contentStyle={{ alignItems: "center" }} onPress={finish}>
          <ThemedText style={styles.buttonText}>Skip</ThemedText>
        </ScalePressable>
      ) : null}
    </ScrollView>
  );
}

const createStyles = (colors: AppColorScheme) => StyleSheet.create({
  content: { padding: 20, gap: 12 },
  center: { flex: 1, alignItems: "center", justifyContent: "center", gap: 14, padding: 24 },
  muted: { opacity: 0.7, fontSize: 14 },
  error: { color: colors.error },
  input: { borderWidth: 1, borderColor: colors.inputBorder, borderRadius: 12, padding: 12, fontSize: 16 },
  option: { borderWidth: 1, borderColor: colors.surfaceBorder, borderRadius: 12, padding: 12, gap: 2 },
  optionOn: { borderColor: colors.tint, backgroundColor: colors.infoSurface },
  button: { borderWidth: 1, borderColor: colors.surfaceBorder, borderRadius: 14, paddingVertical: 14, alignItems: "center" },
  primary: { backgroundColor: colors.tint, borderColor: colors.tint },
  primaryText: { color: colors.onTint, fontWeight: "600" },
  buttonText: { fontWeight: "600" },
  disabled: { opacity: 0.5 },
  row: { flexDirection: "row", alignItems: "center", gap: 10 },
  rowText: { flex: 1 },
});
