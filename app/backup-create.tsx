/**
 * Phase 3 round 3 — create an encrypted backup file.
 *
 * Choose media → app PIN → passphrase typed twice (or a generated 6-word one), with a strength
 * meter: weak is refused, fair needs a "use anyway", and the passphrase cannot be reset or
 * recovered by anyone. While the file is written the screen stays on. Then the file goes to the
 * share sheet or is kept in this app (as the destination policy allows). The temporary copy is
 * deleted when this screen closes.
 */
import type { AppColorScheme } from "@/constants/theme";
import { useColors } from "@/stores/theme-store";
import { activateKeepAwakeAsync, deactivateKeepAwake } from "expo-keep-awake";
import { useRouter, useFocusEffect, usePreventRemove } from "expo-router";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Alert, ScrollView, StyleSheet, Switch, View } from "react-native";
import { useStore } from "zustand";

import { ThemedText } from "@/components/themed-text";
import { TextInput } from "@/components/ui/activity-text-input";
import { ScalePressable } from "@/components/ui/scale-pressable";
import { deliverBackup, type BackupDestinationKind } from "@/lib/backup/backup-destinations";
import { backupDestinationIo, deleteBackupFile } from "@/lib/backup/backup-file-io";
import { checkBackupPassphrase, generateBackupPassphrase, passphrasesMatch } from "@/lib/backup/backup-passphrase";
import type { CreateBackupResult } from "@/lib/backup/backup-service";
import { formatBackupSize } from "@/lib/backup/backup-ui-text";
import { HistoryKeepAwake } from "@/lib/history/keep-awake";
import type { MediaMode } from "@/lib/history/history-protocol";
import { INTRANET_LOCAL_BACKUP_ONLY_TOGGLE_ID } from "@/lib/backup/backup-destinations";
import { useAppServices } from "@/lib/services/app-services-context";
import { useSettingsStore } from "@/stores/settings-store";
import { friendlyErrorMessage } from "@/lib/ui/friendly-error";

const MEDIA: { mode: MediaMode; title: string }[] = [
  { mode: "all", title: "All photos, videos, voice notes and files" },
  { mode: "recent", title: "Media from the last 30 days" },
  { mode: "previews", title: "No media (messages and small previews only)" },
];

const STRENGTH_LABEL = { weak: "Weak", fair: "Fair", strong: "Strong" } as const;
const strengthColor = (colors: AppColorScheme) => ({ weak: colors.error, fair: colors.warning, strong: colors.success }) as const;

export default function BackupCreateScreen() {
  const colors = useColors();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const router = useRouter();
  const services = useAppServices();
  const svc = services.backupService;
  useSettingsStore((s) => s.toggles[INTRANET_LOCAL_BACKUP_ONLY_TOGGLE_ID]);
  const policy = services.backupDestinationPolicy;
  const ui = useStore(svc.ui);
  const [media, setMedia] = useState<MediaMode>("all");
  const [pin, setPin] = useState("");
  const [pass, setPass] = useState("");
  const [confirm, setConfirm] = useState("");
  const [generated, setGenerated] = useState<string | null>(null);
  const [understood, setUnderstood] = useState(false);
  const [acceptFair, setAcceptFair] = useState(false);
  const [result, setResult] = useState<CreateBackupResult | null>(null);
  const [delivered, setDelivered] = useState<BackupDestinationKind | null>(null);
  const [busy, setBusy] = useState(false);
  const resultRef = useRef<{ uri: string; kept: boolean } | null>(null);

  useEffect(() => {
    svc.resetUi();
  }, [svc]);

  const check = useMemo(() => (pass ? checkBackupPassphrase(pass, { pin }) : null), [pass, pin]);
  const running = ui.phase === "preparing" || ui.phase === "writing";

  // Keep the screen on only while the file is being written and this screen is focused.
  const keepAwake = useMemo(() => new HistoryKeepAwake({ activateKeepAwakeAsync, deactivateKeepAwake }, "gdot-backup"), []);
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

  // The temporary file is removed when the screen closes (unless it was kept in the app).
  useEffect(
    () => () => {
      void keepAwake.set(false);
      const r = resultRef.current;
      if (r && !r.kept) void deleteBackupFile(r.uri);
    },
    [keepAwake],
  );

  usePreventRemove(running, () => {
    Alert.alert("Backup running", "Cancel the backup first.", [
      { text: "Keep going", style: "cancel" },
      { text: "Cancel backup", style: "destructive", onPress: () => svc.cancel() },
    ]);
  });

  const canStart = !!check?.ok && pass.length > 0 && confirm.length > 0 && pin.length > 0 && understood && (check.strength !== "fair" || acceptFair) && !busy && !running;

  const start = async () => {
    setBusy(true);
    try {
      const r = await svc.create({ pin, passphrase: pass, confirm, mediaMode: media, acceptFair });
      resultRef.current = { uri: r.uri, kept: false };
      setResult(r);
      setPin("");
      setPass("");
      setConfirm("");
      setGenerated(null);
    } catch (e) {
      const msg = e instanceof Error ? e.message : "Try again.";
      const shown = friendlyErrorMessage(e, "Try again.", "backup-create");
      if ((e as { code?: string }).code !== "CANCELLED") Alert.alert("Backup not made", /AUTH_FAILED|PIN_|wrong pin/i.test(msg) ? "Wrong PIN." : shown);
    } finally {
      setBusy(false);
    }
  };

  const deliver = async (kind: BackupDestinationKind) => {
    if (!result) return;
    try {
      const out = await deliverBackup(kind, { uri: result.uri, name: result.name }, backupDestinationIo, policy);
      if (kind === "local_save") resultRef.current = { uri: out.uri ?? result.uri, kept: true };
      setDelivered(kind);
    } catch (e) {
      Alert.alert("Could not save", friendlyErrorMessage(e, "Try again.", "backup-create"));
    }
  };

  const useGenerated = () => {
    const p = generateBackupPassphrase();
    setGenerated(p);
    setPass(p);
    setConfirm(p);
  };

  if (result) {
    return (
      <ScrollView contentContainerStyle={styles.content} testID="backup-create-done">
        <ThemedText type="subtitle">Backup ready</ThemedText>
        <ThemedText testID="backup-create-summary">
          {result.counts.messages} messages, {result.counts.media} media files, {result.counts.contacts} contacts · {formatBackupSize(result.bytes)}
        </ThemedText>
        <ThemedText style={styles.muted}>Now put the file somewhere safe that is not only this phone. Anyone with the file still needs your backup password.</ThemedText>
        {policy.allowedDestinations().includes("share") ? (
          <ScalePressable testID="backup-dest-share" accessibilityRole="button" style={[styles.button, styles.primary]} contentStyle={{ alignItems: "center" }} onPress={() => void deliver("share")}>
            <ThemedText style={styles.primaryText}>Share or save the file…</ThemedText>
          </ScalePressable>
        ) : null}
        {policy.allowedDestinations().includes("local_save") && delivered !== "local_save" ? (
          <ScalePressable testID="backup-dest-local" accessibilityRole="button" style={styles.button} contentStyle={{ alignItems: "center" }} onPress={() => void deliver("local_save")}>
            <ThemedText style={styles.buttonText}>Keep it in this app</ThemedText>
          </ScalePressable>
        ) : null}
        {delivered ? <ThemedText testID="backup-dest-done">{delivered === "local_save" ? "Kept in this app." : "Shared."}</ThemedText> : null}
        <ScalePressable testID="backup-create-close" accessibilityRole="button" style={styles.button} contentStyle={{ alignItems: "center" }} onPress={() => router.back()}>
          <ThemedText style={styles.buttonText}>Done</ThemedText>
        </ScalePressable>
      </ScrollView>
    );
  }

  if (running || busy) {
    return (
      <View style={styles.center} testID="backup-create-progress">
        <ActivityIndicator />
        <ThemedText>{ui.phase === "writing" ? "Writing backup… " + ui.messages + " messages · " + formatBackupSize(ui.bytes) : "Preparing…"}</ThemedText>
        <ThemedText style={styles.muted}>Keep the app open. The screen stays on until it is done.</ThemedText>
        <ScalePressable testID="backup-create-cancel" accessibilityRole="button" style={styles.button} contentStyle={{ alignItems: "center" }} onPress={() => svc.cancel()}>
          <ThemedText style={styles.buttonText}>Cancel</ThemedText>
        </ScalePressable>
      </View>
    );
  }

  return (
    <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled" testID="backup-create-form">
      <ThemedText type="subtitle">Create a backup</ThemedText>
      <ThemedText type="defaultSemiBold">Media</ThemedText>
      {MEDIA.map((m) => (
        <ScalePressable key={m.mode} testID={"backup-media-" + m.mode} accessibilityRole="radio" accessibilityState={{ selected: media === m.mode }} style={[styles.option, media === m.mode && styles.optionOn]} onPress={() => setMedia(m.mode)}>
          <ThemedText>{m.title}</ThemedText>
        </ScalePressable>
      ))}

      <ThemedText type="defaultSemiBold">App PIN</ThemedText>
      <TextInput testID="backup-pin" value={pin} onChangeText={setPin} secureTextEntry placeholder="Your app PIN" style={styles.input} autoCapitalize="none" autoCorrect={false} />

      <ThemedText type="defaultSemiBold">Backup password</ThemedText>
      <ThemedText style={styles.muted}>At least 12 characters. Not your app PIN. Several random words are easiest to remember.</ThemedText>
      <TextInput testID="backup-pass" value={pass} onChangeText={(t) => (setPass(t), setGenerated(null))} secureTextEntry={!generated} placeholder="Password" style={styles.input} autoCapitalize="none" autoCorrect={false} />
      <TextInput testID="backup-pass-confirm" value={confirm} onChangeText={setConfirm} secureTextEntry={!generated} placeholder="Type it again" style={styles.input} autoCapitalize="none" autoCorrect={false} />
      {check ? (
        <ThemedText testID="backup-strength" style={{ color: strengthColor(colors)[check.strength] }}>
          {STRENGTH_LABEL[check.strength]}
          {check.reason ? " — " + check.reason : ""}
        </ThemedText>
      ) : null}
      {pass && confirm && !passphrasesMatch(pass, confirm) ? <ThemedText testID="backup-mismatch" style={styles.error}>The two passwords are not the same.</ThemedText> : null}
      <ScalePressable testID="backup-generate" accessibilityRole="button" style={styles.button} contentStyle={{ alignItems: "center" }} onPress={useGenerated}>
        <ThemedText style={styles.buttonText}>Suggest a password (6 random words)</ThemedText>
      </ScalePressable>
      {generated ? (
        <View style={styles.generated} testID="backup-generated">
          <ThemedText type="defaultSemiBold" selectable>
            {generated}
          </ThemedText>
          <ThemedText style={styles.muted}>Write these words down on paper, in this order.</ThemedText>
        </View>
      ) : null}
      {check?.strength === "fair" ? (
        <View style={styles.row}>
          <Switch testID="backup-accept-fair" value={acceptFair} onValueChange={setAcceptFair} />
          <ThemedText style={styles.rowText}>Use this password anyway</ThemedText>
        </View>
      ) : null}
      <View style={styles.row}>
        <Switch testID="backup-understood" value={understood} onValueChange={setUnderstood} />
        <ThemedText style={styles.rowText}>I understand: if I forget this password, nobody can open the backup — not even the app team. It cannot be reset.</ThemedText>
      </View>

      <ScalePressable testID="backup-start" accessibilityRole="button" accessibilityState={{ disabled: !canStart }} disabled={!canStart} style={[styles.button, styles.primary, !canStart && styles.disabled]} contentStyle={{ alignItems: "center" }} onPress={() => void start()}>
        <ThemedText style={styles.primaryText}>Create backup</ThemedText>
      </ScalePressable>
      {ui.phase === "error" && ui.errorCode !== "CANCELLED" && ui.error ? (
        <ThemedText testID="backup-error" style={styles.error}>
          {ui.error}
        </ThemedText>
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
  option: { borderWidth: 1, borderColor: colors.surfaceBorder, borderRadius: 12, padding: 12 },
  optionOn: { borderColor: colors.tint, backgroundColor: colors.infoSurface },
  button: { borderWidth: 1, borderColor: colors.surfaceBorder, borderRadius: 14, paddingVertical: 14, alignItems: "center" },
  primary: { backgroundColor: colors.tint, borderColor: colors.tint },
  primaryText: { color: colors.onTint, fontWeight: "600" },
  buttonText: { fontWeight: "600" },
  disabled: { opacity: 0.5 },
  row: { flexDirection: "row", alignItems: "center", gap: 10 },
  rowText: { flex: 1 },
  generated: { borderWidth: 1, borderColor: colors.success, borderRadius: 12, padding: 12, gap: 6 },
});
