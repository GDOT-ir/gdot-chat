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
        Alert.alert("Can't link", friendlyErrorMessage(e, "This code is not valid.", "link-approve"));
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
        Alert.alert("Recovery code", friendlyErrorMessage(e, "Check the 24 words.", "link-approve"));
        return;
      }
    }
    setBusy(true);
    try {
      const deps = await approverDepsFromServices(services);
      if (mode === "pending") {
        const r = await approveLinkPending(deps, scanned);
        Alert.alert("Device added", `It becomes active on ${formatActivation(r.activatesAt)}. You can cancel it in Devices until then.`);
      } else if (mode === "cosign") {
        await startCosign(deps, scanned);
        Alert.alert("Waiting for your other device", "Open Devices on another of your phones and approve the request there.");
      } else {
        await approveLinkWithMik(deps, scanned, { entropy: entropy!, passphrase });
        Alert.alert("Device added", "The new device is active now.");
      }
      void services.deviceLinkService?.refresh();
      router.back();
    } catch (e) {
      Alert.alert("Could not approve", friendlyErrorMessage(e, "Try again.", "link-approve"));
    } finally {
      entropy?.fill(0);
      setBusy(false);
    }
  };

  if (!scanned) {
    return (
      <ScrollView contentContainerStyle={styles.container}>
        <ThemedText type="subtitle">Scan the code on the new phone</ThemedText>
        <ThemedText style={styles.sub}>On the new phone choose “Link to an existing device”. It shows a QR code.</ThemedText>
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
            <ThemedText style={styles.buttonText}>Allow camera</ThemedText>
          </ScalePressable>
        )}
        <ThemedText style={styles.sub}>Or paste the link text:</ThemedText>
        <TextInput testID="link-manual-input" style={styles.input} placeholder="gdot-link:v1:…" autoCapitalize="none" autoCorrect={false} value={manual} onChangeText={setManual} />
        <ScalePressable style={styles.button} contentStyle={{ alignItems: "center" }} disabled={busy || !manual.trim()} onPress={() => void onCode(manual)}>
          {busy ? <ActivityIndicator color={colors.onTint} /> : <ThemedText style={styles.buttonText}>Continue</ThemedText>}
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
      <ThemedText type="subtitle">{`Add “${scanned.qr.name ?? "New device"}”?`}</ThemedText>
      <ThemedText style={styles.sub}>Only continue if the new phone shows exactly this number:</ThemedText>
      <ThemedText type="title" style={styles.code} testID="approve-safety-code">
        {scanned.safetyCode}
      </ThemedText>
      {cosignOnly ? null : option("pending", `Add with ${policy.pendingWindowHours}-hour wait (recommended)`, `Active after ${policy.pendingWindowHours} hours. Your other devices are told and can cancel it.`)}
      {option("cosign", "Approve with a second device", cosignOnly ? "Your account asks for two devices: active as soon as another of your devices also approves." : "Active as soon as another of your devices also approves.")}
      {option("mik", "Approve now with recovery code", "Active at once. Needs your 24 recovery words.")}
      {mode === "mik" ? (
        <>
          <TextInput testID="link-recovery-words" style={[styles.input, styles.words]} multiline placeholder="24 recovery words" autoCapitalize="none" autoCorrect={false} value={words} onChangeText={setWords} />
          <TextInput testID="link-recovery-passphrase" style={styles.input} placeholder="Extra recovery password (only if you set one)" secureTextEntry autoCapitalize="none" value={passphrase} onChangeText={setPassphrase} />
        </>
      ) : null}
      <ScalePressable testID="link-approve-button" style={styles.button} contentStyle={{ alignItems: "center" }} disabled={busy} onPress={() => void onApprove()}>
        {busy ? <ActivityIndicator color={colors.onTint} /> : <ThemedText style={styles.buttonText}>Add device</ThemedText>}
      </ScalePressable>
      <ScalePressable style={styles.secondary} contentStyle={{ alignItems: "center" }} disabled={busy} onPress={() => setScanned(null)}>
        <ThemedText>Numbers don&apos;t match — cancel</ThemedText>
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
