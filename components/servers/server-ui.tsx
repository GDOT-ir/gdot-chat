/**
 * Round 4 — small shared pieces of the server screens: fingerprint text, buttons, the app-PIN
 * confirmation for sensitive changes and the QR scanner.
 */
import type { AppColorScheme } from "@/constants/theme";
import { CameraView, useCameraPermissions } from "expo-camera";
import React, { useState , useMemo } from "react";
import { ActivityIndicator, Modal, StyleSheet, View } from "react-native";

import { ThemedText } from "@/components/themed-text";
import { TextInput } from "@/components/ui/activity-text-input";
import { ScalePressable } from "@/components/ui/scale-pressable";
import { pinFingerprint } from "@/lib/servers/profile-types";
import { useAppServices } from "@/lib/services/app-services-context";
import { useColors } from "@/stores/theme-store";
import { friendlyErrorMessage } from "@/lib/ui/friendly-error";

import { t } from "@/lib/i18n";
export function Fingerprint({ pin, testID }: { pin: string; testID?: string }) {
  const ui = useServerUi();
  let text: string;
  try {
    text = pinFingerprint(pin);
  } catch {
    text = pin;
  }
  return (
    <ThemedText testID={testID} selectable style={ui.mono}>
      {text}
    </ThemedText>
  );
}

export function PrimaryButton(p: { label: string; onPress: () => void; testID?: string; disabled?: boolean; busy?: boolean; danger?: boolean }) {
  const colors = useColors();
  const ui = useServerUi();
  return (
    <ScalePressable
      testID={p.testID}
      accessibilityRole="button"
      disabled={p.disabled || p.busy}
      style={[ui.button, p.danger ? ui.danger : null, p.disabled || p.busy ? ui.disabled : null]}
      contentStyle={{ alignItems: "center" }}
      onPress={p.onPress}
    >
      {p.busy ? <ActivityIndicator color={p.danger ? colors.onError : colors.onTint} /> : <ThemedText style={[ui.buttonText, p.danger ? { color: colors.onError } : null]}>{p.label}</ThemedText>}
    </ScalePressable>
  );
}

export function SecondaryButton(p: { label: string; onPress: () => void; testID?: string; disabled?: boolean }) {
  const ui = useServerUi();
  return (
    <ScalePressable testID={p.testID} accessibilityRole="button" disabled={p.disabled} style={[ui.secondary, p.disabled ? ui.disabled : null]} contentStyle={{ alignItems: "center" }} onPress={p.onPress}>
      <ThemedText style={ui.secondaryText}>{p.label}</ThemedText>
    </ScalePressable>
  );
}

export function Field(p: {
  label: string;
  value: string;
  onChangeText: (t: string) => void;
  testID?: string;
  placeholder?: string;
  multiline?: boolean;
  secure?: boolean;
  keyboardType?: "default" | "number-pad" | "url";
}) {
  const colors = useColors();
  const ui = useServerUi();
  return (
    <View style={ui.field}>
      <ThemedText type="defaultSemiBold">{p.label}</ThemedText>
      <TextInput
        testID={p.testID}
        value={p.value}
        onChangeText={p.onChangeText}
        placeholder={p.placeholder}
        placeholderTextColor={colors.textMuted}
        multiline={p.multiline}
        secureTextEntry={p.secure}
        keyboardType={p.keyboardType}
        autoCapitalize="none"
        autoCorrect={false}
        style={[ui.input, { color: colors.text }, p.multiline ? ui.multiline : null]}
      />
    </View>
  );
}

/**
 * Sensitive server changes (a new pin, leaf pinning, removing a server) need the app PIN when the
 * phone has one, so a locked phone in someone else's hands cannot redirect or erase an account.
 */
export function AppPinPrompt(p: { visible: boolean; title: string; onCancel: () => void; onConfirmed: () => void }) {
  const services = useAppServices();
  const colors = useColors();
  const ui = useServerUi();
  const [pin, setPin] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const confirm = async () => {
    setBusy(true);
    setError(null);
    try {
      await services.kekManager.confirmPin(pin);
      setPin("");
      p.onConfirmed();
    } catch (e) {
      setError(friendlyErrorMessage(e, t("history.wrongPin"), "server-ui"));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal visible={p.visible} transparent animationType="fade" onRequestClose={p.onCancel}>
      <View style={ui.backdrop}>
        <View style={[ui.sheet, { backgroundColor: colors.background }]} testID="server-pin-prompt">
          <ThemedText type="subtitle">{p.title}</ThemedText>
          <ThemedText style={ui.muted}>{t("serverPin.enterAppPin")}</ThemedText>
          <Field label={t("backupCreate.appPin")} value={pin} onChangeText={setPin} secure keyboardType="number-pad" testID="server-pin-input" />
          {error ? (
            <ThemedText testID="server-pin-error" style={ui.error}>
              {error}
            </ThemedText>
          ) : null}
          <PrimaryButton label={t("recovery.confirm")} testID="server-pin-confirm" busy={busy} disabled={!pin} onPress={() => void confirm()} />
          <SecondaryButton
            label={t("mesh.cancel")}
            testID="server-pin-cancel"
            onPress={() => {
              setPin("");
              setError(null);
              p.onCancel();
            }}
          />
        </View>
      </View>
    </Modal>
  );
}

/** Ask for the app PIN only when this phone has one (a fresh install has nothing to protect yet). */
export function usePinGuard(): { guard: (title: string, run: () => void) => void; prompt: React.ReactElement } {
  const services = useAppServices();
  const [pending, setPending] = useState<{ title: string; run: () => void } | null>(null);
  const guard = (title: string, run: () => void) => {
    void services.kekManager
      .hasKek()
      .catch(() => true)
      .then((has) => (has ? setPending({ title, run }) : run()));
  };
  const prompt = (
    <AppPinPrompt
      visible={!!pending}
      title={pending?.title ?? ""}
      onCancel={() => setPending(null)}
      onConfirmed={() => {
        const run = pending?.run;
        setPending(null);
        run?.();
      }}
    />
  );
  return { guard, prompt };
}

export function QrScanModal(p: { visible: boolean; title: string; onCode: (text: string) => void; onClose: () => void }) {
  const ui = useServerUi();
  const [permission, requestPermission] = useCameraPermissions();
  const [done, setDone] = useState(false);
  return (
    <Modal visible={p.visible} animationType="slide" onRequestClose={p.onClose} onShow={() => setDone(false)}>
      <View style={ui.scanRoot} testID="server-qr-scan">
        <ThemedText type="subtitle">{p.title}</ThemedText>
        {permission?.granted ? (
          <View style={ui.camera}>
            <CameraView
              style={StyleSheet.absoluteFill}
              barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
              onBarcodeScanned={
                done
                  ? undefined
                  : (r: { data: string }) => {
                      setDone(true);
                      p.onCode(r.data);
                    }
              }
            />
          </View>
        ) : (
          <PrimaryButton label={t("serverPin.allowCamera")} onPress={() => void requestPermission()} />
        )}
        <SecondaryButton label={t("common.close")} testID="server-qr-close" onPress={p.onClose} />
      </View>
    </Modal>
  );
}

const createServerUi = (colors: AppColorScheme) => StyleSheet.create({
  container: { padding: 20, gap: 14, paddingBottom: 48 },
  mono: { writingDirection: "ltr", fontFamily: "monospace", fontSize: 13, lineHeight: 19 },
  muted: { opacity: 0.75 },
  warn: { color: colors.warning },
  error: { color: colors.error },
  card: { borderWidth: 1, borderColor: colors.surfaceBorder, borderRadius: 16, padding: 14, gap: 6 },
  row: { flexDirection: "row", alignItems: "center", gap: 10 },
  button: { backgroundColor: colors.tint, padding: 14, borderRadius: 12, alignItems: "center" },
  danger: { backgroundColor: colors.error },
  disabled: { opacity: 0.5 },
  buttonText: { color: colors.onTint, fontWeight: "600" },
  secondary: { borderWidth: 1, borderColor: colors.tint, padding: 14, borderRadius: 12, alignItems: "center" },
  secondaryText: { color: colors.tint, fontWeight: "600" },
  field: { gap: 6 },
  input: { borderWidth: 1, borderColor: colors.inputBorder, borderRadius: 12, padding: 12, fontSize: 15 },
  multiline: { minHeight: 70, textAlignVertical: "top" },
  backdrop: { flex: 1, backgroundColor: colors.overlay, justifyContent: "center", padding: 24 },
  sheet: { borderRadius: 18, padding: 20, gap: 12 },
  scanRoot: { flex: 1, padding: 24, gap: 16, justifyContent: "center" },
  camera: { height: 320, borderRadius: 16, overflow: "hidden" },
});

export function useServerUi() {
  const colors = useColors();
  return useMemo(() => createServerUi(colors), [colors]);
}
