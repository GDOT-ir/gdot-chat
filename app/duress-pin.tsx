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

import { t } from "@/lib/i18n";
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
  const duressNoun = digitsOnly ? t("nav.duressPin") : secretKind === "passphrase" ? t("duress.titlePassword") : t("nav.duressPin");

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
      Alert.alert(t("lock.dataErased"), messageForAppAuthCode("ATTEMPTS_EXHAUSTED"));
      router.replace("/(auth)/login" as Href);
      return;
    }
    const msg = code === "AUTH_FAILED" ? t("duress.wrongAppPin") : code === "NATIVE_ARGON2_UNAVAILABLE" ? t("duress.unavailable") : friendlyErrorMessage(e, t("common.somethingWrongShort"), "duress-pin");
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
      Alert.alert(duressNoun, friendlyErrorMessage(e, t("lock.invalidPinTitle"), "duress-pin"));
      return;
    }
    if (digitsOnly && !/^\d+$/.test(duress)) {
      Alert.alert(duressNoun, t("duress.digitsOnlyAlert"));
      return;
    }
    if (duress !== confirm) {
      Alert.alert(duressNoun, t("duress.mismatch"));
      return;
    }
    if (duress === appPin) {
      Alert.alert(duressNoun, messageForAppAuthCode("DURESS_PIN_INVALID"));
      return;
    }
    void run(duressNoun, () => kekManager.setDuressPin(appPin, duress), t("duress.saved"));
  };

  const onRemove = () => {
    void run(duressNoun, () => kekManager.removeDuressPin(appPin), t("duress.removed"));
  };

  const input = [styles.input, { borderColor: colors.surfaceBorder, color: colors.text }];
  return (
    <ScrollView contentContainerStyle={[styles.container, { backgroundColor: colors.background }]} keyboardShouldPersistTaps="handled">
      <ThemedText testID="duress-explainer">
        {t("duress.body")}
      </ThemedText>
      <View style={styles.warnings} testID="duress-consequences">
        <ThemedText style={styles.muted}>{t("duress.bulletHistory")}</ThemedText>
        <ThemedText style={styles.muted}>{t("duress.bulletAccount")}</ThemedText>
        <ThemedText style={styles.muted}>{t("duress.bulletOnline")}</ThemedText>
        <ThemedText style={styles.muted}>{t("duress.bulletNeverShows")}</ThemedText>
        {fingerprintOn ? (
          <ThemedText style={[styles.warning, { color: colors.warning }]} testID="duress-fingerprint-warning">
            {t("duress.bulletBiometric", { Biometric: biometric.capitalized, biometric: biometric.label })}
          </ThemedText>
        ) : null}
      </View>
      <TextInput testID="duress-app-pin" style={input} placeholder={t("backupCreate.pinPlaceholder")} placeholderTextColor={colors.icon} secureTextEntry value={appPin} onChangeText={setAppPin} autoCapitalize="none" />
      <TextInput testID="duress-new-pin" style={input} placeholder={t("duress.field", { noun: duressNoun, min: APP_PIN_MIN_LENGTH, digitsOnly: digitsOnly ? t("duress.digitsOnly") : "" })} placeholderTextColor={colors.icon} secureTextEntry value={duress} onChangeText={setDuress} autoCapitalize="none" />
      <TextInput testID="duress-confirm-pin" style={input} placeholder={t("duress.fieldAgain", { noun: duressNoun })} placeholderTextColor={colors.icon} secureTextEntry value={confirm} onChangeText={setConfirm} autoCapitalize="none" />
      <ScalePressable testID="duress-save" disabled={busy || !appPin || !duress} style={[styles.button, { backgroundColor: colors.tint }]} contentStyle={{ alignItems: "center" }} onPress={onSave}>
        {busy ? <ActivityIndicator color={colors.onTint} /> : <ThemedText style={[styles.buttonText, { color: colors.onTint }]}>{t("duress.save", { noun: duressNoun.toLowerCase() })}</ThemedText>}
      </ScalePressable>
      <ScalePressable testID="duress-remove" disabled={busy || !appPin} style={[styles.button, styles.secondary, { borderColor: colors.surfaceBorder }]} contentStyle={{ alignItems: "center" }} onPress={onRemove}>
        <ThemedText>{t("serverDetail.removeTitle", { server: duressNoun.toLowerCase() })}</ThemedText>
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
