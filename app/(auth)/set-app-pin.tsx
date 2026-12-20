import { type Href, useRouter } from "expo-router";
import type { AppColorScheme } from "@/constants/theme";
import { useColors } from "@/stores/theme-store";
import React, { useEffect, useState , useMemo } from "react";
import {
  ActivityIndicator,
  Alert,
  StyleSheet,
  Switch,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

import { TextInput } from "@/components/ui/activity-text-input";
import { ThemedText } from "@/components/themed-text";
import { ScalePressable } from "@/components/ui/scale-pressable";
import { AppAuthError } from "@/lib/auth/app-auth-error";
import { recoverWithServices, registerWithServices, registrationErrorMessage, signInWithServices } from "@/lib/auth/account-flows";
import {
  peekPendingAppPinAuth,
  setPendingAppPinAuth,
  takePendingAppPinAuth,
} from "@/lib/auth/pending-app-pin-auth";
import { clearPendingRegistration } from "@/lib/auth/pending-registration";
import { useBiometricLabel } from "@/lib/session/biometric-label";
import { zeroize } from "@/lib/identity/bytes";
import {
  APP_PIN_MIN_LENGTH,
  validateAppPin,
} from "@/lib/crypto/pin-kek";
import { useAppLock } from "@/lib/providers/app-lock-provider";
import { useAuth } from "@/lib/providers/auth-provider";
import { useAppServices } from "@/lib/services/app-services-context";

/** Let the spinner paint before the (still-heavy) registration work starts. */
function yieldToUi(): Promise<void> {
  return new Promise((resolve) => {
    requestAnimationFrame(() => {
      requestAnimationFrame(() => resolve());
    });
  });
}

export default function SetAppPinScreen() {
  const colors = useColors();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const router = useRouter();
  const { refresh } = useAuth();
  const { unlock, beginSuppressBackgroundLock, endSuppressBackgroundLock } = useAppLock();
  const services = useAppServices();
  const pending = peekPendingAppPinAuth();
  const [isCreate, setIsCreate] = useState(pending?.kind === "register" || pending?.kind === "recover");

  const [pin, setPin] = useState("");
  const [confirm, setConfirm] = useState("");
  const [loading, setLoading] = useState(false);
  /** Strong biometric usable → offer the optional fingerprint shortcut (on by default). */
  const biometric = useBiometricLabel();
  const [canBiometric, setCanBiometric] = useState(false);
  const [useBiometric, setUseBiometric] = useState(true);

  useEffect(() => {
    void services.kekManager.canUseBiometric().then(setCanBiometric, () => setCanBiometric(false));
  }, [services.kekManager]);

  useEffect(() => {
    const current = peekPendingAppPinAuth();
    if (!current) {
      router.replace("/(auth)/login" as Href);
      return;
    }
    // No KEK yet = choose a new app PIN; otherwise unlock with the existing one (app lock kept).
    void services.kekManager.hasKek().then((has) => setIsCreate(!has));
  }, [router, services.kekManager]);

  const onSubmit = async () => {
    const pendingAuth = takePendingAppPinAuth();
    if (!pendingAuth) {
      router.replace("/(auth)/login" as Href);
      return;
    }

    try {
      validateAppPin(pin);
    } catch (e) {
      const status = (e as { status?: unknown })?.status;
      if (pendingAuth.kind === "register" && (status === 409 || status === 400)) {
        // Username problem: back to the username (the recovery code stays the same).
        zeroize(pendingAuth.recoveryEntropy);
        Alert.alert("Registration failed", registrationErrorMessage(e));
        router.replace("/(auth)/register" as Href);
        return;
      }
      setPendingAppPinAuth(pendingAuth);
      Alert.alert(
        "Invalid PIN",
        e instanceof Error ? e.message : "Check your app PIN",
      );
      return;
    }

    if (isCreate && pin !== confirm) {
      setPendingAppPinAuth(pendingAuth);
      Alert.alert("PIN mismatch", "App PIN and confirmation do not match");
      return;
    }

    setLoading(true);
    await yieldToUi();
    beginSuppressBackgroundLock();
    try {
      if (pendingAuth.kind === "register") {
        await registerWithServices(services, {
          username: pendingAuth.username,
          deviceName: pendingAuth.deviceName,
          recoveryEntropy: pendingAuth.recoveryEntropy,
          appPin: pin,
          enableBiometric: isCreate && canBiometric && useBiometric,
        });
        clearPendingRegistration();
        zeroize(pendingAuth.recoveryEntropy);
      } else if (pendingAuth.kind === "recover") {
        await recoverWithServices(services, {
          recoveryEntropy: pendingAuth.recoveryEntropy,
          passphrase: pendingAuth.passphrase,
          deviceName: pendingAuth.deviceName,
          appPin: pin,
          enableBiometric: isCreate && canBiometric && useBiometric,
        });
        zeroize(pendingAuth.recoveryEntropy);
      } else {
        await signInWithServices(services, pin);
      }
      await refresh();
      // DB already open + KEK cached — mark unlocked so /lock skips a second PIN.
      await unlock();
      // Round 3: after account recovery, offer to restore chats from a backup file (can be skipped).
      router.replace((pendingAuth.kind === "recover" ? "/backup-restore?fresh=1" : "/lock") as Href);
    } catch (e) {
      const status = (e as { status?: unknown })?.status;
      if (pendingAuth.kind === "register" && (status === 409 || status === 400)) {
        // Username problem: back to the username (the recovery code stays the same).
        zeroize(pendingAuth.recoveryEntropy);
        Alert.alert("Registration failed", registrationErrorMessage(e));
        router.replace("/(auth)/register" as Href);
        return;
      }
      setPendingAppPinAuth(pendingAuth);
      Alert.alert(
        pendingAuth.kind === "register" ? "Registration failed" : pendingAuth.kind === "recover" ? "Recovery failed" : "Sign-in failed",
        e instanceof AppAuthError
          ? e.message
          : pendingAuth.kind === "register"
            ? registrationErrorMessage(e)
            : e instanceof Error
              ? e.message
              : "Unknown error",
      );
    } finally {
      endSuppressBackgroundLock();
      setLoading(false);
    }
  };

  return (
    <SafeAreaView style={styles.container}>
      <ThemedText type="title" style={styles.title}>
        {isCreate ? "Set app PIN" : "Enter app PIN"}
      </ThemedText>
      <ThemedText style={styles.sub}>
        {isCreate
          ? `Choose an app PIN (at least ${APP_PIN_MIN_LENGTH} characters; letters and symbols allowed). It protects your encrypted database and always unlocks the app — ${biometric.label} is only an optional shortcut on top.`
          : "Enter the app PIN that protects your encrypted database on this device."}
      </ThemedText>
      <TextInput
        style={styles.input}
        testID="set-pin-input"
        placeholder={`App PIN (min ${APP_PIN_MIN_LENGTH})`}
        secureTextEntry
        autoCapitalize="none"
        autoCorrect={false}
        editable={!loading}
        value={pin}
        onChangeText={setPin}
      />
      {isCreate ? (
        <TextInput
          style={styles.input}
          testID="set-pin-confirm-input"
          placeholder="Confirm app PIN"
          secureTextEntry
          autoCapitalize="none"
          autoCorrect={false}
          editable={!loading}
          value={confirm}
          onChangeText={setConfirm}
        />
      ) : null}
      {isCreate && canBiometric ? (
        <View style={styles.switchRow}>
          <ThemedText style={styles.switchLabel}>{`Also unlock with ${biometric.label}`}</ThemedText>
          <Switch
            testID="enable-biometric-switch"
            accessibilityLabel={`Also unlock with ${biometric.label}`}
            value={useBiometric}
            onValueChange={setUseBiometric}
            disabled={loading}
          />
        </View>
      ) : null}
      <ScalePressable
        style={styles.button}
        disabled={loading}
        testID="set-pin-submit-button"
        onPress={() => void onSubmit()}
      >
        {loading ? (
          <View style={styles.busyRow} accessibilityLabel="Securing your PIN…">
            <ActivityIndicator color={colors.onTint} />
            <ThemedText style={styles.buttonText}>Securing your PIN…</ThemedText>
          </View>
        ) : (
          <ThemedText style={styles.buttonText}>
            {isCreate ? "Continue" : "Unlock"}
          </ThemedText>
        )}
      </ScalePressable>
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
  switchRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginTop: 4 },
  switchLabel: { flex: 1, marginRight: 12 },
  busyRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  buttonText: { color: colors.onTint, fontWeight: "600" },
});
