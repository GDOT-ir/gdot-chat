import { type Href, useRouter } from "expo-router";
import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  StyleSheet,
  TextInput,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

import { ThemedText } from "@/components/themed-text";
import { ScalePressable } from "@/components/ui/scale-pressable";
import {
  type AppAuthErrorCode,
  messageForAppAuthCode,
} from "@/lib/auth/app-auth-error";
import { APP_PIN_MIN_LENGTH, validateAppPin } from "@/lib/crypto/pin-kek";
import type { LockMode } from "@/lib/db/kek-manager";
import { useAppLock } from "@/lib/providers/app-lock-provider";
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
  const [busy, setBusy] = useState(false);
  const [lockMode, setLockMode] = useState<LockMode | null>(null);
  const [pin, setPin] = useState("");
  const [newPin, setNewPin] = useState("");
  const [confirmPin, setConfirmPin] = useState("");
  /** Legacy fingerprint-only install: unlocked by fingerprint, PIN still to be set. */
  const [mustSetPin, setMustSetPin] = useState(false);
  const unlockInFlightRef = useRef(false);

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
    [unlock, router, kekManager],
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
          {`An app PIN is now required on every phone. Your fingerprint stays as a shortcut, but the PIN always works — choose one with at least ${APP_PIN_MIN_LENGTH} characters. Your chats are kept.`}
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
          Unlock with your fingerprint once more, then set the app PIN that is now required.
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
            <ThemedText style={styles.buttonText}>Unlock with fingerprint</ThemedText>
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
          ? "Use your fingerprint, or enter your app PIN, to open your encrypted database."
          : "Enter your app PIN to open your encrypted database."}
      </ThemedText>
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
        disabled={busy}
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
          <ThemedText style={styles.secondaryText}>Unlock with fingerprint</ThemedText>
        </ScalePressable>
      ) : null}
    </SafeAreaView>
  );
}

function showUnlockAlert(code: AppAuthErrorCode) {
  const title =
    code === "STRONG_BIOMETRIC_REQUIRED"
      ? "Fingerprint required"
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
                  ? "Fingerprint shortcut reset"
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
