/**
 * Create account (Phase 1 step 7): username only — no password. Next: the 24-word recovery code
 * (/(auth)/recovery-code), then /(auth)/finish-registration creates the account (app lock first:
 * the required app PIN, optional fingerprint). Round 5: a rate-limited "is this username free?"
 * check runs BEFORE the 24 words are shown, so nobody writes down a code for a taken name.
 */
import type { AppColorScheme } from "@/constants/theme";
import { useColors } from "@/stores/theme-store";
import { type Href, Link, useRouter } from "expo-router";
import React, { useState , useMemo } from "react";
import { ActivityIndicator, Alert, StyleSheet, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

import { TextInput } from "@/components/ui/activity-text-input";
import { ThemedText } from "@/components/themed-text";
import { ScalePressable } from "@/components/ui/scale-pressable";
import { MAX_USERNAME_LENGTH } from "@/lib/auth/account-flows";
import { isValidUsername, normalizeUsername, USERNAME_RULE_MESSAGE } from "@/lib/auth/username";
import {
  peekPendingRegistration,
  setPendingRegistration,
  updatePendingRegistration,
} from "@/lib/auth/pending-registration";
import { setPendingRecoverySetup } from "@/lib/identity/pending-recovery-code";
import { defaultDeviceName } from "@/lib/identity/device-name";
import { generateRecoveryEntropy } from "@/lib/identity/recovery-code";
import { useAppServices } from "@/lib/services/app-services-context";
import { useBiometricLabel } from "@/lib/session/biometric-label";

export default function RegisterScreen() {
  const colors = useColors();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const biometric = useBiometricLabel();
  const router = useRouter();
  const existing = peekPendingRegistration();
  const [username, setUsername] = useState(existing?.username ?? "");
  const [checking, setChecking] = useState(false);
  const { accountsApi } = useAppServices();

  const onContinue = async () => {
    const name = normalizeUsername(username);
    if (!isValidUsername(name)) {
      Alert.alert("Choose a username", USERNAME_RULE_MESSAGE);
      return;
    }
    setChecking(true);
    try {
      const r = await accountsApi.usernameAvailable(name);
      if (!r.available) {
        Alert.alert(
          r.reason === "invalid" ? "Choose a username" : "Username taken",
          r.reason === "invalid"
            ? USERNAME_RULE_MESSAGE
            : `"${name}" is already taken. Try another one.`,
        );
        return;
      }
    } catch (e) {
      const status = (e as { status?: number })?.status;
      Alert.alert(
        "Could not check the username",
        status === 429 ? "Too many tries. Wait a minute and try again." : "Check your connection and try again.",
      );
      return;
    } finally {
      setChecking(false);
    }
    const current = peekPendingRegistration();
    if (current?.codeConfirmed) {
      // The recovery code is already written down (e.g. the first username was taken): keep it.
      updatePendingRegistration({ username: name });
      router.replace("/(auth)/finish-registration" as Href);
      return;
    }
    const entropy = generateRecoveryEntropy();
    setPendingRegistration({ username: name, deviceName: defaultDeviceName(), recoveryEntropy: entropy, codeConfirmed: false });
    // The recovery-code screen zeroises its copy when it is done.
    setPendingRecoverySetup({ entropy: entropy.slice(), next: "/(auth)/finish-registration" });
    router.push("/(auth)/recovery-code" as Href);
  };

  return (
    <SafeAreaView style={styles.container}>
      <ThemedText type="title" style={styles.title}>
        Create account
      </ThemedText>
      <ThemedText style={styles.sub}>
        {`No password: your account lives on this phone, protected by its secure hardware and your ${biometric.label} or app PIN. Next you get a 24-word recovery code — the only way back in if you lose all your phones.`}
      </ThemedText>
      <TextInput
        style={styles.input}
        testID="register-username-input"
        placeholder="Username"
        autoCapitalize="none"
        autoCorrect={false}
        maxLength={MAX_USERNAME_LENGTH}
        value={username}
        onChangeText={setUsername}
      />
      <ScalePressable testID="register-continue-button" style={styles.button} disabled={checking} onPress={() => void onContinue()}>
        {checking ? (
          <View accessibilityLabel="Checking username…">
            <ActivityIndicator color={colors.onTint} />
          </View>
        ) : (
          <ThemedText style={styles.buttonText}>Continue</ThemedText>
        )}
      </ScalePressable>
      <Link href={"/(auth)/login" as Href} asChild>
        <ScalePressable style={styles.link}>
          <ThemedText type="link">Already have an account?</ThemedText>
        </ScalePressable>
      </Link>
    </SafeAreaView>
  );
}

const createStyles = (colors: AppColorScheme) => StyleSheet.create({
  container: { flex: 1, padding: 24, gap: 12 },
  title: { marginBottom: 8 },
  sub: { opacity: 0.75, marginBottom: 8 },
  input: {
    borderWidth: 1,
    borderColor: colors.inputBorder,
    borderRadius: 10,
    padding: 12,
    fontSize: 16,
  },
  button: {
    backgroundColor: colors.tint,
    padding: 14,
    borderRadius: 10,
    alignItems: "center",
    marginTop: 8,
  },
  buttonText: { color: colors.onTint, fontWeight: "600" },
  link: { marginTop: 16, alignItems: "center" },
});
