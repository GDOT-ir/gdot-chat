/**
 * Existing phone: approve a new device (Phase 1 step 8). Scan the QR the NEW phone shows (or paste
 * its text), compare the 8-digit check code, then choose how to add it:
 *   - Pending (default): active after the account's waiting time (48 h unless changed in Device approval rules); your other devices are told and can cancel it. Hidden when the account requires two devices;
 *   - With a second device: active as soon as another of your devices also approves;
 *   - With your recovery code: active at once (24 words, + passphrase if you set one).
 */
import type { AppColorScheme } from "@/constants/theme";
import { useColors } from "@/stores/theme-store";
import { CameraView, useCameraPermissions } from "expo-camera";
import { useRouter } from "expo-router";
import { useStore } from "zustand";
import React, { useCallback, useRef, useState , useMemo } from "react";
import { ActivityIndicator, Alert, ScrollView, StyleSheet, View } from "react-native";

import { TextInput } from "@/components/ui/activity-text-input";

import { ThemedText } from "@/components/themed-text";
import { ScalePressable } from "@/components/ui/scale-pressable";
import { approverDepsFromServices } from "@/lib/auth/link-flows";
import {
  approveLinkPending,
  approveLinkWithMik,
  inspectLink,
  startCosign,
  type ScannedLink,
} from "@/lib/identity/device-linking";
import { formatActivation } from "@/lib/identity/device-name";
import { parseRecoveryPhrase } from "@/lib/identity/recovery-code";
import { useAppServices } from "@/lib/services/app-services-context";
import { friendlyErrorMessage } from "@/lib/ui/friendly-error";

import { t } from "@/lib/i18n";
type Mode = "pending" | "cosign" | "mik";

export default function LinkApproveScreen() {
  const colors = useColors();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const router = useRouter();
  const services = useAppServices();
  const [permission, requestPermission] = useCameraPermissions();
  const [manual, setManual] = useState("");
  const [scanned, setScanned] = useState<ScannedLink | null>(null);
  const policy = useStore(services.deviceLinkService.store, (s) => s.policy);
  const cosignOnly = policy.addMode === "cosign";
  const [chosen, setMode] = useState<Mode>("pending");
  // An account that requires two devices has no waiting-time option (the server and contacts would refuse it).
  const mode: Mode = cosignOnly && chosen === "pending" ? "cosign" : chosen;
  const [words, setWords] = useState("");
  const [passphrase, setPassphrase] = useState("");
  const [busy, setBusy] = useState(false);
  const handlingRef = useRef(false);

  const onCode = useCallback(
    async (text: string) => {
      if (handlingRef.current) return;
      handlingRef.current = true;
      setBusy(true);
      try {
        setScanned(await inspectLink(services.linkSessionsApi, text.trim()));
      } catch (e) {
        Alert.alert(t("linkApprove.cantLink"), friendlyErrorMessage(e, t("history.invalidCode"), "link-approve"));
      } finally {
        setBusy(false);
        handlingRef.current = false;
      }
    },
    [services.linkSessionsApi],
  );

  const onApprove = async () => {
    if (!scanned) return;
    let entropy: Uint8Array | null = null;
    if (mode === "mik") {
      try {
        entropy = parseRecoveryPhrase(words);
      } catch (e) {
        Alert.alert(t("recovery.alertTitle"), friendlyErrorMessage(e, t("recovery.checkWords"), "link-approve"));
        return;
      }
    }
    setBusy(true);
    try {
      const deps = await approverDepsFromServices(services);
      if (mode === "pending") {
        const r = await approveLinkPending(deps, scanned);
        Alert.alert(t("linkApprove.addedTitle"), t("linkApprove.addedWait", { date: formatActivation(r.activatesAt) }));
      } else if (mode === "cosign") {
        await startCosign(deps, scanned);
        Alert.alert(t("linkApprove.waitingTitle"), t("linkApprove.waitingBody"));
      } else {
        await approveLinkWithMik(deps, scanned, { entropy: entropy!, passphrase });
        Alert.alert(t("linkApprove.addedTitle"), t("linkApprove.addedActive"));
      }
      void services.deviceLinkService?.refresh();
      router.back();
    } catch (e) {
      Alert.alert(t("devices.approveFailed"), friendlyErrorMessage(e, "Try again.", "link-approve"));
    } finally {
      entropy?.fill(0);
      setBusy(false);
    }
  };

  if (!scanned) {
    return (
      <ScrollView contentContainerStyle={styles.container}>
        <ThemedText type="subtitle">{t("linkApprove.scanTitle")}</ThemedText>
        <ThemedText style={styles.sub}>{t("linkApprove.scanBody")}</ThemedText>
        {permission?.granted ? (
          <View style={styles.camera}>
            <CameraView
              testID="link-camera"
              style={StyleSheet.absoluteFill}
              barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
              onBarcodeScanned={busy ? undefined : (r: { data: string }) => void onCode(r.data)}
            />
          </View>
        ) : (
          <ScalePressable style={styles.button} contentStyle={{ alignItems: "center" }} onPress={() => void requestPermission()}>
            <ThemedText style={styles.buttonText}>{t("serverPin.allowCamera")}</ThemedText>
          </ScalePressable>
        )}
        <ThemedText style={styles.sub}>{t("linkApprove.pasteLabel")}</ThemedText>
        <TextInput testID="link-manual-input" style={styles.input} placeholder={t("linkApprove.pastePlaceholder")} autoCapitalize="none" autoCorrect={false} value={manual} onChangeText={setManual} />
        <ScalePressable style={styles.button} contentStyle={{ alignItems: "center" }} disabled={busy || !manual.trim()} onPress={() => void onCode(manual)}>
          {busy ? <ActivityIndicator color={colors.onTint} /> : <ThemedText style={styles.buttonText}>{t("register.continue")}</ThemedText>}
        </ScalePressable>
      </ScrollView>
    );
  }

  const option = (m: Mode, title: string, detail: string) => (
    <ScalePressable
      testID={`link-mode-${m}`}
      accessibilityRole="radio"
      accessibilityState={{ selected: mode === m }}
      style={[styles.option, mode === m && styles.optionSelected]}
      contentStyle={{ gap: 4 }}
      onPress={() => setMode(m)}
    >
      <ThemedText type="defaultSemiBold">{`${mode === m ? "● " : "○ "}${title}`}</ThemedText>
      <ThemedText style={styles.sub}>{detail}</ThemedText>
    </ScalePressable>
  );

  return (
    <ScrollView contentContainerStyle={styles.container}>
      <ThemedText type="subtitle">{t("linkApprove.addTitle", { name: scanned.qr.name ?? t("common.newDevice") })}</ThemedText>
      <ThemedText style={styles.sub}>{t("linkApprove.checkNumber")}</ThemedText>
      <ThemedText type="title" style={styles.code} testID="approve-safety-code">
        {scanned.safetyCode}
      </ThemedText>
      {cosignOnly ? null : option("pending", t("linkApprove.waitOption", { hours: policy.pendingWindowHours }), t("linkApprove.waitBody", { hours: policy.pendingWindowHours }))}
      {option("cosign", t("linkApprove.secondDevice"), cosignOnly ? t("linkApprove.secondDeviceAsks") : t("linkApprove.secondDeviceBody"))}
      {option("mik", t("linkApprove.recoveryOption"), t("linkApprove.recoveryBody"))}
      {mode === "mik" ? (
        <>
          <TextInput testID="link-recovery-words" style={[styles.input, styles.words]} multiline placeholder={t("common.recoveryWordsPlaceholder")} autoCapitalize="none" autoCorrect={false} value={words} onChangeText={setWords} />
          <TextInput testID="link-recovery-passphrase" style={styles.input} placeholder={t("common.extraRecoveryPasswordPlaceholder")} secureTextEntry autoCapitalize="none" value={passphrase} onChangeText={setPassphrase} />
        </>
      ) : null}
      <ScalePressable testID="link-approve-button" style={styles.button} contentStyle={{ alignItems: "center" }} disabled={busy} onPress={() => void onApprove()}>
        {busy ? <ActivityIndicator color={colors.onTint} /> : <ThemedText style={styles.buttonText}>{t("linkApprove.addButton")}</ThemedText>}
      </ScalePressable>
      <ScalePressable style={styles.secondary} contentStyle={{ alignItems: "center" }} disabled={busy} onPress={() => setScanned(null)}>
        <ThemedText>{t("linkApprove.numbersDontMatch")}</ThemedText>
      </ScalePressable>
    </ScrollView>
  );
}

const createStyles = (colors: AppColorScheme) => StyleSheet.create({
  container: { padding: 20, gap: 12 },
  sub: { opacity: 0.75 },
  camera: { height: 280, borderRadius: 12, overflow: "hidden" },
  input: { borderWidth: 1, borderColor: colors.inputBorder, borderRadius: 10, padding: 12, fontSize: 16 },
  words: { minHeight: 90, textAlignVertical: "top" },
  button: { backgroundColor: colors.tint, padding: 14, borderRadius: 10, alignItems: "center" },
  buttonText: { color: colors.onTint, fontWeight: "600" },
  secondary: { padding: 12, alignItems: "center" },
  option: { borderWidth: 1, borderColor: colors.surfaceBorder, borderRadius: 10, padding: 12, gap: 4 },
  optionSelected: { borderColor: colors.tint, borderWidth: 2 },
  code: { textAlign: "center", letterSpacing: 4 },
});
