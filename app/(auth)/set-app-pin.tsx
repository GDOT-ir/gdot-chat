import { type Href, useRouter } from "expo-router";
import type { AppColorScheme } from "@/constants/theme";
import { useColors } from "@/stores/theme-store";
import React, { useEffect, useRef, useState , useMemo } from "react";
import {
  ActivityIndicator,
  Alert,
  StyleSheet,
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
import { createRegistrationProgress, REGISTRATION_STAGE_LABELS, type RegistrationStage } from "@/lib/auth/registration-progress";
import { useBiometricLabel } from "@/lib/session/biometric-label";
import { detectSecretKind, saveSecretKind } from "@/lib/session/lock-prefs";
import { zeroize } from "@/lib/identity/bytes";
import {
  APP_PIN_MIN_LENGTH,
  validateAppPin,
} from "@/lib/crypto/pin-kek";
import { useAppLock } from "@/lib/providers/app-lock-provider";
import { useAuth } from "@/lib/providers/auth-provider";
import { useAppServices } from "@/lib/services/app-services-context";
import { friendlyErrorMessage } from "@/lib/ui/friendly-error";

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
  const [stage, setStage] = useState<RegistrationStage>("securing-pin");
  const stageLabel = REGISTRATION_STAGE_LABELS[stage];
  const registrationController = useRef<AbortController | null>(null);
  useEffect(
    () => () => {
      registrationController.current?.abort();
      registrationController.current = null;
    },
    [],
  );
  const biometric = useBiometricLabel();

  // SEC-09: never leave the typed PIN / password in React state after leaving this screen.
  useEffect(
    () => () => {
      setPin("");
      setConfirm("");
    },
    [],
  );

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
        "Invalid PIN or password",
        friendlyErrorMessage(e, "Check your PIN or password", "set-app-pin"),
      );
      return;
    }

    if (isCreate && pin !== confirm) {
      setPendingAppPinAuth(pendingAuth);
      Alert.alert("PIN or password mismatch", "The PIN or password and its confirmation do not match");
      return;
    }

    setStage("securing-pin");
    setLoading(true);
    const isRegistration = pendingAuth.kind === "register";
    const timing = createRegistrationProgress(undefined, isRegistration ? undefined : false);
    const controller = new AbortController();
    if (isRegistration) registrationController.current = controller;
    let completed = false;
    await yieldToUi();
    beginSuppressBackgroundLock();
    try {
      if (pendingAuth.kind === "register") {
        await registerWithServices(services, {
          signal: controller.signal,
          username: pendingAuth.username,
          deviceName: pendingAuth.deviceName,
          recoveryEntropy: pendingAuth.recoveryEntropy,
          appPin: pin,
          // Biometrics are offered on the separate optional step after setup, never enabled here.
          enableBiometric: false,
          onStage: setStage,
        });
        clearPendingRegistration();
        zeroize(pendingAuth.recoveryEntropy);
      } else if (pendingAuth.kind === "recover") {
        await recoverWithServices(services, {
          recoveryEntropy: pendingAuth.recoveryEntropy,
          passphrase: pendingAuth.passphrase,
          deviceName: pendingAuth.deviceName,
          appPin: pin,
          enableBiometric: false,
          onStage: setStage,
        });
        zeroize(pendingAuth.recoveryEntropy);
      } else {
        await signInWithServices(services, pin);
      }
      if (isCreate) {
        // Non-secret: remembers whether the user chose digits only or a password.
        await saveSecretKind(detectSecretKind(pin)).catch(() => undefined);
      }
      // SEC-09: the secret leaves React state as soon as it has been used.
      setPin("");
      setConfirm("");
      await timing.time("refresh-auth", () => refresh());
      // DB already open + KEK cached — mark unlocked so the next screen does not ask again.
      await timing.time("unlock", () => unlock());
      // Round 3: after account recovery, offer to restore chats from a backup file (can be skipped).
      const afterSetup = pendingAuth.kind === "recover" ? "/backup-restore?fresh=1" : "/(tabs)/chats";
      if (!isCreate) {
        // Existing app lock on this phone: keep the previous behaviour (lock screen decides).
        await timing.time("navigate", async () => {
          router.replace((pendingAuth.kind === "recover" ? "/backup-restore?fresh=1" : "/lock") as Href);
        });
        completed = true;
        return;
      }
      // Fresh setup: straight into the app, after an optional biometrics step when the phone
      // supports strong hardware-backed biometrics. Never bounce through /lock.
      const eligible = await timing.time("check-biometrics", () => services.kekManager.canUseBiometric().catch(() => false));
      await timing.time("navigate", async () => {
        router.replace(
          (eligible ? `/enable-biometrics?next=${encodeURIComponent(afterSetup)}` : afterSetup) as Href,
        );
      });
      completed = true;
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
      if (registrationController.current === controller) registrationController.current = null;
      timing.finish(completed ? "ok" : "failed");
      endSuppressBackgroundLock();
      setLoading(false);
    }
  };

  return (
    <SafeAreaView style={styles.container}>
      <ThemedText type="title" style={styles.title}>
        {isCreate ? "Set PIN or password" : "Enter app PIN"}
      </ThemedText>
      <ThemedText style={styles.sub}>
        {isCreate
          ? `Choose a PIN (digits) or a password (letters and symbols), at least ${APP_PIN_MIN_LENGTH} characters. It protects your chats on this phone and always unlocks the app — ${biometric.label} is only an optional shortcut you can turn on next.`
          : "Enter the app PIN that protects your chats on this phone."}
      </ThemedText>
      <TextInput
        style={styles.input}
        testID="set-pin-input"
        placeholder={isCreate ? `PIN or password (min ${APP_PIN_MIN_LENGTH})` : `App PIN (min ${APP_PIN_MIN_LENGTH})`}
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
          placeholder="Confirm PIN or password"
          secureTextEntry
          autoCapitalize="none"
          autoCorrect={false}
          editable={!loading}
          value={confirm}
          onChangeText={setConfirm}
        />
      ) : null}
      <ScalePressable
        style={styles.button}
        contentStyle={{ alignItems: "center" }}
        disabled={loading}
        testID="set-pin-submit-button"
        onPress={() => void onSubmit()}
      >
        {loading ? (
          <View style={styles.busyRow} accessibilityLabel={stageLabel} accessibilityLiveRegion="polite">
            <ActivityIndicator color={colors.onTint} />
            <ThemedText style={styles.buttonText} testID="set-pin-stage-label">{stageLabel}</ThemedText>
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
  busyRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  buttonText: { color: colors.onTint, fontWeight: "600" },
});
