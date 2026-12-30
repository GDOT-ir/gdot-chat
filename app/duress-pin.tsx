/**
 * Phase 2 round 4 (D5 = A): set, replace or remove the duress PIN. Typing the duress PIN on the
 * lock screen silently erases everything on this phone and shows the first-launch screen.
 * Needs the real app PIN. The app cannot tell whether an emergency erase PIN is set (by design: nothing
 * readable on the phone says so), so this screen never shows "on" or "off".
 */
import { type Href, useRouter } from "expo-router";
import React, { useEffect, useState } from "react";
import { ActivityIndicator, Alert, Platform, ScrollView, StyleSheet, View } from "react-native";

import { TextInput } from "@/components/ui/activity-text-input";

import { ThemedText } from "@/components/themed-text";
import { ScalePressable } from "@/components/ui/scale-pressable";
import { AppAuthError, messageForAppAuthCode } from "@/lib/auth/app-auth-error";
import { APP_PIN_MIN_LENGTH, validateAppPin } from "@/lib/crypto/pin-kek";
import { useAppServices } from "@/lib/services/app-services-context";
import { useBiometricLabel } from "@/lib/session/biometric-label";
import { defaultLockPrefs, loadLockPrefs, type SecretKind } from "@/lib/session/lock-prefs";
import { useColors } from "@/stores/theme-store";
import { friendlyErrorMessage } from "@/lib/ui/friendly-error";

export default function DuressPinScreen() {
  const router = useRouter();
  const colors = useColors();
  const { kekManager } = useAppServices();
  const [appPin, setAppPin] = useState("");
  const [duress, setDuress] = useState("");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const biometric = useBiometricLabel();
  const [fingerprintOn, setFingerprintOn] = useState(false);
  const [secretKind, setSecretKind] = useState<SecretKind | undefined>(undefined);

  useEffect(() => {
    void loadLockPrefs(defaultLockPrefs(Platform.OS)).then(
      (prefs) => setSecretKind(prefs.secretKind),
      () => setSecretKind(undefined),
    );
  }, []);

  // A digits-only app PIN shows only the numeric keypad on the lock screen, so a duress code with
  // letters or symbols could never be typed there. A password shows the full keyboard.
  const digitsOnly = secretKind === "pin";
  const duressNoun = digitsOnly ? "Emergency erase PIN" : secretKind === "passphrase" ? "Emergency erase password" : "Emergency erase PIN";

  useEffect(() => {
    void kekManager.getLockMode().then((m) => setFingerprintOn(m === "pin_biometric"), () => undefined);
  }, [kekManager]);

  const fail = (e: unknown, title: string) => {
    const code = e instanceof AppAuthError ? e.code : null;
    if (code === "SILENT_WIPE") {
      router.replace("/(auth)/login" as Href);
      return;
    }
    if (code === "ATTEMPTS_EXHAUSTED") {
      Alert.alert("Data erased", messageForAppAuthCode("ATTEMPTS_EXHAUSTED"));
      router.replace("/(auth)/login" as Href);
      return;
    }
    const msg = code === "AUTH_FAILED" ? "Wrong app PIN." : code === "NATIVE_ARGON2_UNAVAILABLE" ? "This version of the app cannot use an emergency erase PIN yet. Update the app and unlock once with your app PIN." : friendlyErrorMessage(e, "Something went wrong.", "duress-pin");
    Alert.alert(title, msg);
  };

  const run = async (title: string, fn: () => Promise<void>, done: string) => {
    setBusy(true);
    try {
      await fn();
      setAppPin("");
      setDuress("");
      setConfirm("");
      Alert.alert(title, done);
      router.back();
    } catch (e) {
      fail(e, title);
    } finally {
      setBusy(false);
    }
  };

  const onSave = () => {
    try {
      validateAppPin(duress);
    } catch (e) {
      Alert.alert(duressNoun, friendlyErrorMessage(e, "Invalid PIN", "duress-pin"));
      return;
    }
    if (digitsOnly && !/^\d+$/.test(duress)) {
      Alert.alert(duressNoun, "Your app PIN uses digits only, so the lock screen shows a numeric keypad. Use digits only for the emergency erase PIN.");
      return;
    }
    if (duress !== confirm) {
      Alert.alert(duressNoun, "The two emergency erase PINs do not match.");
      return;
    }
    if (duress === appPin) {
      Alert.alert(duressNoun, messageForAppAuthCode("DURESS_PIN_INVALID"));
      return;
    }
    void run(duressNoun, () => kekManager.setDuressPin(appPin, duress), "Emergency erase PIN saved.");
  };

  const onRemove = () => {
    void run(duressNoun, () => kekManager.removeDuressPin(appPin), "Emergency erase PIN removed (if one was set).");
  };

  const input = [styles.input, { borderColor: colors.surfaceBorder, color: colors.text }];
  return (
    <ScrollView contentContainerStyle={[styles.container, { backgroundColor: colors.background }]} keyboardShouldPersistTaps="handled">
      <ThemedText testID="duress-explainer">
        An emergency erase PIN looks like a normal unlock, but it erases everything Gdot Chat stores on this phone and then shows the start screen, as if the app had just been installed.
      </ThemedText>
      <View style={styles.warnings} testID="duress-consequences">
        <ThemedText style={styles.muted}>• Your message history on this phone is lost for good (there is no backup).</ThemedText>
        <ThemedText style={styles.muted}>• Your account stays. Get it back with your recovery code, or link this phone again from another device.</ThemedText>
        <ThemedText style={styles.muted}>• If the phone is online, it removes itself from your devices first; your contacts see a “device removed” notice.</ThemedText>
        <ThemedText style={styles.muted}>• For safety the app never shows whether an emergency erase PIN is set. Saving again replaces it.</ThemedText>
        {fingerprintOn ? (
          <ThemedText style={[styles.warning, { color: colors.warning }]} testID="duress-fingerprint-warning">
            {`• ${biometric.capitalized} unlock skips the emergency erase PIN. Consider turning the ${biometric.label} shortcut off in Settings.`}
          </ThemedText>
        ) : null}
      </View>
      <TextInput testID="duress-app-pin" style={input} placeholder="Your app PIN" placeholderTextColor={colors.icon} secureTextEntry value={appPin} onChangeText={setAppPin} autoCapitalize="none" />
      <TextInput testID="duress-new-pin" style={input} placeholder={`${duressNoun} (at least ${APP_PIN_MIN_LENGTH} characters${digitsOnly ? ", digits only" : ""})`} placeholderTextColor={colors.icon} secureTextEntry value={duress} onChangeText={setDuress} autoCapitalize="none" />
      <TextInput testID="duress-confirm-pin" style={input} placeholder={`${duressNoun} again`} placeholderTextColor={colors.icon} secureTextEntry value={confirm} onChangeText={setConfirm} autoCapitalize="none" />
      <ScalePressable testID="duress-save" disabled={busy || !appPin || !duress} style={[styles.button, { backgroundColor: colors.tint }]} contentStyle={{ alignItems: "center" }} onPress={onSave}>
        {busy ? <ActivityIndicator color={colors.onTint} /> : <ThemedText style={[styles.buttonText, { color: colors.onTint }]}>{`Save ${duressNoun.toLowerCase()}`}</ThemedText>}
      </ScalePressable>
      <ScalePressable testID="duress-remove" disabled={busy || !appPin} style={[styles.button, styles.secondary, { borderColor: colors.surfaceBorder }]} contentStyle={{ alignItems: "center" }} onPress={onRemove}>
        <ThemedText>{`Remove ${duressNoun.toLowerCase()}`}</ThemedText>
      </ScalePressable>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flexGrow: 1, padding: 20, gap: 12 },
  warnings: { gap: 4 },
  muted: { opacity: 0.75 },
  warning: {},
  input: { borderWidth: 1, borderRadius: 10, paddingHorizontal: 12, paddingVertical: 10, fontSize: 16 },
  button: { borderRadius: 10, paddingVertical: 12, alignItems: "center" },
  buttonText: { fontWeight: "600" },
  secondary: { borderWidth: 1, backgroundColor: "transparent" },
});
