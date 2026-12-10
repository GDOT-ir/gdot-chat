/**
 * Existing phone: approve a new device (Phase 1 step 8). Scan the QR the NEW phone shows (or paste
 * its text), compare the 8-digit check code, then choose how to add it:
 *   - Pending (default): active after 48 h; your other devices are told and can cancel it;
 *   - With a second device: active as soon as another of your devices also approves;
 *   - With your recovery code: active at once (24 words, + passphrase if you set one).
 */
import { CameraView, useCameraPermissions } from "expo-camera";
import { useRouter } from "expo-router";
import React, { useCallback, useRef, useState } from "react";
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

type Mode = "pending" | "cosign" | "mik";

export default function LinkApproveScreen() {
  const router = useRouter();
  const services = useAppServices();
  const [permission, requestPermission] = useCameraPermissions();
  const [manual, setManual] = useState("");
  const [scanned, setScanned] = useState<ScannedLink | null>(null);
  const [mode, setMode] = useState<Mode>("pending");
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
        Alert.alert("Can't link", e instanceof Error ? e.message : "This code is not valid.");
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
        Alert.alert("Recovery code", e instanceof Error ? e.message : "Check the 24 words.");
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
      Alert.alert("Could not approve", e instanceof Error ? e.message : "Try again.");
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
          <ScalePressable style={styles.button} onPress={() => void requestPermission()}>
            <ThemedText style={styles.buttonText}>Allow camera</ThemedText>
          </ScalePressable>
        )}
        <ThemedText style={styles.sub}>Or paste the link text:</ThemedText>
        <TextInput testID="link-manual-input" style={styles.input} placeholder="gdot-link:v1:…" autoCapitalize="none" autoCorrect={false} value={manual} onChangeText={setManual} />
        <ScalePressable style={styles.button} disabled={busy || !manual.trim()} onPress={() => void onCode(manual)}>
          {busy ? <ActivityIndicator color="#fff" /> : <ThemedText style={styles.buttonText}>Continue</ThemedText>}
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
      {option("pending", "Add with 48-hour wait (recommended)", "Active after 48 hours. Your other devices are told and can cancel it.")}
      {option("cosign", "Approve with a second device", "Active as soon as another of your devices also approves.")}
      {option("mik", "Approve now with recovery code", "Active at once. Needs your 24 recovery words.")}
      {mode === "mik" ? (
        <>
          <TextInput testID="link-recovery-words" style={[styles.input, styles.words]} multiline placeholder="24 recovery words" autoCapitalize="none" autoCorrect={false} value={words} onChangeText={setWords} />
          <TextInput testID="link-recovery-passphrase" style={styles.input} placeholder="Passphrase (only if you set one)" secureTextEntry autoCapitalize="none" value={passphrase} onChangeText={setPassphrase} />
        </>
      ) : null}
      <ScalePressable testID="link-approve-button" style={styles.button} disabled={busy} onPress={() => void onApprove()}>
        {busy ? <ActivityIndicator color="#fff" /> : <ThemedText style={styles.buttonText}>Add device</ThemedText>}
      </ScalePressable>
      <ScalePressable style={styles.secondary} disabled={busy} onPress={() => setScanned(null)}>
        <ThemedText>Numbers don&apos;t match — cancel</ThemedText>
      </ScalePressable>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { padding: 20, gap: 12 },
  sub: { opacity: 0.75 },
  camera: { height: 280, borderRadius: 12, overflow: "hidden" },
  input: { borderWidth: 1, borderColor: "#94a3b8", borderRadius: 10, padding: 12, fontSize: 16 },
  words: { minHeight: 90, textAlignVertical: "top" },
  button: { backgroundColor: "#3B82F6", padding: 14, borderRadius: 10, alignItems: "center" },
  buttonText: { color: "#fff", fontWeight: "600" },
  secondary: { padding: 12, alignItems: "center" },
  option: { borderWidth: 1, borderColor: "#94a3b8", borderRadius: 10, padding: 12, gap: 4 },
  optionSelected: { borderColor: "#3B82F6", borderWidth: 2 },
  code: { textAlign: "center", letterSpacing: 4 },
});
