import { type Href, useRouter } from "expo-router";
import React, { useCallback, useEffect, useRef, useState } from "react";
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
import {
  type AppAuthErrorCode,
  messageForAppAuthCode,
} from "@/lib/auth/app-auth-error";
import { APP_PIN_MIN_LENGTH, validateAppPin } from "@/lib/crypto/pin-kek";
import { formatWait } from "@/lib/crypto/pin-lockout";
import type { LockMode, PinAttemptStatus } from "@/lib/db/kek-manager";
import { useAppLock } from "@/lib/providers/app-lock-provider";
import { getBiometricLabelCapitalized, getDefaultBiometricKind, useBiometricLabel } from "@/lib/session/biometric-label";
import { useAppServices } from "@/lib/services/app-services-context";

/** Survives React Strict Mode remounts; keyed by lockEpoch. */
const handledAutoUnlockEpochs = new Set<number>();

function yieldToUi(): Promise<void> {
  return new Promise((resolve) => {
    requestAnimationFrame(() => {
      requestAnimationFrame(() => resolve());
    });
  });
}

/**
 * Lock screen. Round 5: the app PIN always unlocks; the fingerprint is an optional shortcut
 * ("pin_biometric"). A legacy fingerprint-only install ("biometric_only") unlocks with the
 * fingerprint once more and must then set the now-required PIN before it can continue (same
 * KEK, so nothing is lost).
 */
export default function LockScreen() {
  const router = useRouter();
  const { kekManager } = useAppServices();
  const { unlock, isUnlocked, dbReady, lockEpoch, beginSuppressBackgroundLock, endSuppressBackgroundLock } = useAppLock();
  const biometric = useBiometricLabel();
  const [busy, setBusy] = useState(false);
  const [lockMode, setLockMode] = useState<LockMode | null>(null);
  const [pin, setPin] = useState("");
  const [newPin, setNewPin] = useState("");
  const [confirmPin, setConfirmPin] = useState("");
  /** Legacy fingerprint-only install: unlocked by fingerprint, PIN still to be set. */
  const [mustSetPin, setMustSetPin] = useState(false);
  const unlockInFlightRef = useRef(false);
  /** Round 3: wrong-PIN count, attempts left before the wipe, and the current delay. */
  const [attempts, setAttempts] = useState<PinAttemptStatus | null>(null);
  const [waitLeftMs, setWaitLeftMs] = useState(0);

  const refreshAttempts = useCallback(async () => {
    const status = (await kekManager.getPinAttemptStatus?.().catch(() => null)) ?? null;
    setAttempts(status);
    setWaitLeftMs(status?.waitMs ?? 0);
  }, [kekManager]);

  useEffect(() => {
    void refreshAttempts();
  }, [refreshAttempts]);

  // Countdown for the display only; the real delay is enforced by KekManager (monotonic clock).
  useEffect(() => {
    if (waitLeftMs <= 0) return;
    const t = setTimeout(() => {
      const next = Math.max(0, waitLeftMs - 1000);
      setWaitLeftMs(next);
      if (next === 0) void refreshAttempts();
    }, 1000);
    return () => clearTimeout(t);
  }, [waitLeftMs, refreshAttempts]);

  useEffect(() => {
    if (isUnlocked && dbReady && !mustSetPin) {
      router.replace("/(tabs)/chats" as Href);
    }
  }, [isUnlocked, dbReady, mustSetPin, router]);

  const tryUnlock = useCallback(
    async (appPin?: string) => {
      if (unlockInFlightRef.current) return;
      unlockInFlightRef.current = true;
      setBusy(true);
      try {
        await yieldToUi();
        const result = await unlock(appPin);
        if (result.ok) {
          router.replace("/(tabs)/chats" as Href);
          return;
        }
        if (result.code === "USER_CANCEL") return;
        if (result.code === "SILENT_WIPE") {
          // Round 4 duress PIN: no message at all — the first-launch screen, as after a fresh install.
          router.replace("/(auth)/login" as Href);
          return;
        }
        if (result.code === "ATTEMPTS_EXHAUSTED") {
          // The phone was wiped: back to the first-launch screen, as after a fresh install.
          Alert.alert("Data erased", messageForAppAuthCode("ATTEMPTS_EXHAUSTED"));
          router.replace("/(auth)/login" as Href);
          return;
        }
        if (appPin) await refreshAttempts();
        // Round 2: the fingerprint shortcut may have been reset / need one PIN unlock first.
        if (result.code === "BIOMETRIC_RESET" || result.code === "PIN_UPGRADE_REQUIRED") {
          setLockMode(await kekManager.getLockMode());
        }
        showUnlockAlert(result.code);
      } finally {
        unlockInFlightRef.current = false;
        setBusy(false);
      }
    },
    [unlock, router, kekManager, refreshAttempts],
  );

  /** Legacy install: fingerprint unwraps the KEK (cached), the app stays locked until a PIN is set. */
  const legacyBiometricUnlock = useCallback(async () => {
    if (unlockInFlightRef.current) return;
    unlockInFlightRef.current = true;
    setBusy(true);
    beginSuppressBackgroundLock();
    try {
      await yieldToUi();
      await kekManager.getPassphraseForDb();
      setMustSetPin(true);
    } catch (e) {
      const code = (e as { code?: AppAuthErrorCode })?.code ?? "UNKNOWN";
      if (code !== "USER_CANCEL") showUnlockAlert(code);
    } finally {
      endSuppressBackgroundLock();
      unlockInFlightRef.current = false;
      setBusy(false);
    }
  }, [kekManager, beginSuppressBackgroundLock, endSuppressBackgroundLock]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const mode = await kekManager.getLockMode();
      if (cancelled) return;
      setLockMode(mode);
      if (handledAutoUnlockEpochs.has(lockEpoch)) return;
      if (mode === "biometric_only") {
        handledAutoUnlockEpochs.add(lockEpoch);
        // Never enter without a PIN: a warm session goes straight to "set your PIN".
        if (kekManager.hasCachedPassphrase()) setMustSetPin(true);
        else void legacyBiometricUnlock();
        return;
      }
      // Warm session after login/register: passphrase still cached (lock clears it
      // synchronously). Do not key off db.isOpen() — close() is async and races.
      if (kekManager.hasCachedPassphrase()) {
        handledAutoUnlockEpochs.add(lockEpoch);
        void tryUnlock();
        return;
      }
      if (mode === "pin") return;
      handledAutoUnlockEpochs.add(lockEpoch);
      void tryUnlock();
    })();
    return () => {
      cancelled = true;
    };
  }, [kekManager, lockEpoch, tryUnlock, legacyBiometricUnlock]);

  const onPinUnlock = () => {
    if (pin.length < APP_PIN_MIN_LENGTH) {
      Alert.alert(
        "Invalid PIN",
        `App PIN must be at least ${APP_PIN_MIN_LENGTH} characters`,
      );
      return;
    }
    void tryUnlock(pin);
  };

  const onSetRequiredPin = async () => {
    try {
      validateAppPin(newPin);
    } catch (e) {
      Alert.alert("Invalid PIN", e instanceof Error ? e.message : "Check your app PIN");
      return;
    }
    if (newPin !== confirmPin) {
      Alert.alert("PIN mismatch", "App PIN and confirmation do not match");
      return;
    }
    setBusy(true);
    try {
      await yieldToUi();
      await kekManager.setRequiredPin(newPin);
      setNewPin("");
      setConfirmPin("");
      setMustSetPin(false);
      setLockMode(await kekManager.getLockMode());
    } catch (e) {
      setBusy(false);
      Alert.alert("Could not save the PIN", e instanceof Error ? e.message : "Try again");
      return;
    }
    setBusy(false);
    void tryUnlock(); // KEK still cached: opens the DB without another prompt.
  };

  if (lockMode === null) {
    return (
      <SafeAreaView style={styles.container}>
        <ActivityIndicator />
      </SafeAreaView>
    );
  }

  if (mustSetPin) {
    return (
      <SafeAreaView style={styles.container}>
        <ThemedText type="title">Set your app PIN</ThemedText>
        <ThemedText style={styles.sub}>
          {`An app PIN is now required on every phone. Your ${biometric.label} stays as a shortcut, but the PIN always works — choose one with at least ${APP_PIN_MIN_LENGTH} characters. Your chats are kept.`}
        </ThemedText>
        <TextInput
          style={styles.input}
          placeholder={`New app PIN (min ${APP_PIN_MIN_LENGTH})`}
          secureTextEntry
          autoCapitalize="none"
          autoCorrect={false}
          editable={!busy}
          value={newPin}
          onChangeText={setNewPin}
        />
        <TextInput
          style={styles.input}
          placeholder="Confirm app PIN"
          secureTextEntry
          autoCapitalize="none"
          autoCorrect={false}
          editable={!busy}
          value={confirmPin}
          onChangeText={setConfirmPin}
        />
        <ScalePressable style={styles.button} disabled={busy} onPress={() => void onSetRequiredPin()}>
          {busy ? (
            <View style={styles.busyRow} accessibilityLabel="Securing your PIN…">
              <ActivityIndicator color="#fff" />
              <ThemedText style={styles.buttonText}>Securing your PIN…</ThemedText>
            </View>
          ) : (
            <ThemedText style={styles.buttonText}>Save PIN and continue</ThemedText>
          )}
        </ScalePressable>
      </SafeAreaView>
    );
  }

  if (lockMode === "biometric_only") {
    return (
      <SafeAreaView style={styles.container}>
        <ThemedText type="title">Locked</ThemedText>
        <ThemedText style={styles.sub}>
          {`Unlock with your ${biometric.label} once more, then set the app PIN that is now required.`}
        </ThemedText>
        <ScalePressable
          style={styles.button}
          disabled={busy}
          testID="biometric-unlock-button"
          onPress={() => void legacyBiometricUnlock()}
        >
          {busy ? (
            <ActivityIndicator color="#fff" />
          ) : (
            <ThemedText style={styles.buttonText}>{`Unlock with ${biometric.label}`}</ThemedText>
          )}
        </ScalePressable>
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={styles.container}>
      <ThemedText type="title">Locked</ThemedText>
      <ThemedText style={styles.sub}>
        {lockMode === "pin_biometric"
          ? `Use ${biometric.label}, or enter your app PIN, to open your encrypted database.`
          : "Enter your app PIN to open your encrypted database."}
      </ThemedText>
      {waitLeftMs > 0 ? (
        <ThemedText style={styles.warning} testID="pin-lockout-countdown">
          {`Too many wrong PINs. Try again in ${formatWait(waitLeftMs)}.`}
        </ThemedText>
      ) : null}
      {attempts && attempts.failedCount > 0 && attempts.attemptsLeft > 0 ? (
        <ThemedText style={styles.warning} testID="pin-attempts-left">
          {attempts.attemptsLeft === 1
            ? "Last attempt: one more wrong PIN erases all Gdot Chat data on this phone."
            : `${attempts.attemptsLeft} attempts left before all Gdot Chat data on this phone is erased.`}
        </ThemedText>
      ) : null}
      <TextInput
        style={styles.input}
        placeholder={`App PIN (min ${APP_PIN_MIN_LENGTH})`}
        secureTextEntry
        autoCapitalize="none"
        autoCorrect={false}
        editable={!busy}
        value={pin}
        onChangeText={setPin}
      />
      <ScalePressable
        style={styles.button}
        disabled={busy || waitLeftMs > 0}
        testID="pin-unlock-button"
        onPress={onPinUnlock}
      >
        {busy ? (
          <View style={styles.busyRow} accessibilityLabel="Securing your PIN…">
            <ActivityIndicator color="#fff" />
            <ThemedText style={styles.buttonText}>Securing your PIN…</ThemedText>
          </View>
        ) : (
          <ThemedText style={styles.buttonText}>Unlock</ThemedText>
        )}
      </ScalePressable>
      {lockMode === "pin_biometric" ? (
        <ScalePressable
          style={styles.secondaryButton}
          disabled={busy}
          testID="biometric-unlock-button"
          onPress={() => void tryUnlock()}
        >
          <ThemedText style={styles.secondaryText}>{`Unlock with ${biometric.label}`}</ThemedText>
        </ScalePressable>
      ) : null}
    </SafeAreaView>
  );
}

function showUnlockAlert(code: AppAuthErrorCode, biometricCapitalized: string = getBiometricLabelCapitalized(getDefaultBiometricKind())) {
  const title =
    code === "STRONG_BIOMETRIC_REQUIRED"
      ? `${biometricCapitalized} required`
      : code === "NOT_ENROLLED"
        ? "Biometrics not set up"
        : code === "PIN_REQUIRED" || code === "PIN_INVALID"
          ? "App PIN required"
          : code === "NATIVE_SCRYPT_UNAVAILABLE" || code === "NATIVE_ARGON2_UNAVAILABLE"
            ? "Native crypto unavailable"
            : code === "DEVICE_KEY_GONE"
              ? "This phone's secure key is gone"
              : code === "PIN_UPGRADE_REQUIRED"
                ? "Enter your app PIN"
                : code === "BIOMETRIC_RESET"
                  ? `${biometricCapitalized} shortcut reset`
                  : "Unlock failed";
  Alert.alert(title, messageForAppAuthCode(code));
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    justifyContent: "center",
    alignItems: "center",
    padding: 24,
    gap: 16,
  },
  sub: { opacity: 0.7, textAlign: "center" },
  warning: { color: "#DC2626", textAlign: "center", fontWeight: "600" },
  input: {
    alignSelf: "stretch",
    borderWidth: 1,
    borderColor: "#94a3b8",
    borderRadius: 10,
    padding: 12,
    fontSize: 16,
  },
  button: {
    backgroundColor: "#3B82F6",
    paddingHorizontal: 32,
    paddingVertical: 14,
    borderRadius: 10,
    minWidth: 160,
    alignItems: "center",
  },
  secondaryButton: { paddingHorizontal: 24, paddingVertical: 10 },
  secondaryText: { color: "#3B82F6", fontWeight: "600" },
  busyRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  buttonText: { color: "#fff", fontWeight: "600" },
});
