/**
 * Settings → Change PIN or password. Asks for the current secret, then the new one twice, and
 * re-wraps the local database key with kekManager.changePin (chats are kept). The lock screen's
 * PIN-vs-password preference is updated by changePin itself.
 * SEC-09: every typed secret is cleared from React state after submit and when the screen unmounts.
 */
import { type Href, useRouter } from "expo-router";
import React, { useEffect, useMemo, useState } from "react";
import { ActivityIndicator, Alert, ScrollView, StyleSheet } from "react-native";

import type { AppColorScheme } from "@/constants/theme";
import { TextInput } from "@/components/ui/activity-text-input";
import { ThemedText } from "@/components/themed-text";
import { ScalePressable } from "@/components/ui/scale-pressable";
import { AppAuthError, messageForAppAuthCode } from "@/lib/auth/app-auth-error";
import { APP_PIN_MIN_LENGTH, validateAppPin } from "@/lib/crypto/pin-kek";
import { useAppServices } from "@/lib/services/app-services-context";
import { useColors } from "@/stores/theme-store";

export default function ChangePinScreen() {
  const router = useRouter();
  const colors = useColors();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const { kekManager } = useAppServices();
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState(false);

  const clearAll = () => {
    setCurrent("");
    setNext("");
    setConfirm("");
  };

  useEffect(() => () => clearAll(), []);

  const onSubmit = async () => {
    if (busy) return;
    setError(null);
    setSuccess(false);
    if (!current) {
      setError("Enter your current PIN or password.");
      return;
    }
    try {
      validateAppPin(next);
    } catch (e) {
      setError(e instanceof Error ? e.message.replace(/App PIN/g, "PIN or password") : "Invalid PIN or password.");
      return;
    }
    if (next !== confirm) {
      setError("The new PIN or password and its confirmation do not match.");
      return;
    }
    if (next === current) {
      setError("Choose a new PIN or password that is different from the current one.");
      return;
    }
    setBusy(true);
    try {
      await kekManager.changePin(current, next);
      clearAll();
      setSuccess(true);
      Alert.alert("PIN or password changed", "Your new PIN or password unlocks the app from now on.");
    } catch (e) {
      clearAll();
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
      setError(
        code === "AUTH_FAILED" || code === "PIN_INVALID"
          ? "Wrong current PIN or password."
          : e instanceof Error
            ? e.message
            : "Could not change your PIN or password.",
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <ScrollView
      contentContainerStyle={styles.container}
      keyboardShouldPersistTaps="handled"
      testID="change-pin-screen"
    >
      <ThemedText>
        Enter your current PIN or password, then choose a new one. You can use digits only (a PIN) or letters and symbols (a password). Your chats stay on this phone.
      </ThemedText>
      <ThemedText style={styles.muted} testID="change-pin-duress-note">
        If you switch between a digits-only PIN and a password, and you use a duress code, update the duress code afterwards so you can still type it on the lock screen.
      </ThemedText>
      <TextInput
        testID="change-pin-current"
        style={styles.input}
        placeholder="Current PIN or password"
        placeholderTextColor={colors.icon}
        secureTextEntry
        autoCapitalize="none"
        autoCorrect={false}
        editable={!busy}
        value={current}
        onChangeText={setCurrent}
      />
      <TextInput
        testID="change-pin-new"
        style={styles.input}
        placeholder={`New PIN or password (min ${APP_PIN_MIN_LENGTH})`}
        placeholderTextColor={colors.icon}
        secureTextEntry
        autoCapitalize="none"
        autoCorrect={false}
        editable={!busy}
        value={next}
        onChangeText={setNext}
      />
      <TextInput
        testID="change-pin-confirm"
        style={styles.input}
        placeholder="Confirm new PIN or password"
        placeholderTextColor={colors.icon}
        secureTextEntry
        autoCapitalize="none"
        autoCorrect={false}
        editable={!busy}
        value={confirm}
        onChangeText={setConfirm}
      />
      {error ? (
        <ThemedText style={styles.error} testID="change-pin-error">{error}</ThemedText>
      ) : null}
      {success ? (
        <ThemedText style={styles.success} testID="change-pin-success">PIN or password changed.</ThemedText>
      ) : null}
      <ScalePressable
        testID="change-pin-submit"
        disabled={busy}
        style={styles.button}
        contentStyle={{ alignItems: "center" }}
        accessibilityRole="button"
        onPress={() => void onSubmit()}
      >
        {busy ? <ActivityIndicator color={colors.onTint} /> : <ThemedText style={styles.buttonText}>Change PIN or password</ThemedText>}
      </ScalePressable>
    </ScrollView>
  );
}

const createStyles = (colors: AppColorScheme) =>
  StyleSheet.create({
    container: { flexGrow: 1, padding: 20, gap: 12, backgroundColor: colors.background },
    muted: { color: colors.textSecondary },
    input: {
      borderWidth: 1,
      borderColor: colors.inputBorder,
      borderRadius: 10,
      paddingHorizontal: 12,
      paddingVertical: 10,
      fontSize: 16,
      color: colors.text,
    },
    error: { color: colors.error, fontWeight: "600" },
    success: { color: colors.success, fontWeight: "600" },
    button: { backgroundColor: colors.tint, borderRadius: 10, paddingVertical: 12, alignItems: "center" },
    buttonText: { color: colors.onTint, fontWeight: "600" },
  });
