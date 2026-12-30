import { type Href, useFocusEffect, useRouter } from "expo-router";
import type { AppColorScheme } from "@/constants/theme";
import { useColors } from "@/stores/theme-store";
import React, { useCallback, useEffect, useRef, useState , useMemo } from "react";
import {
  ActivityIndicator,
  Alert,
  Platform,
  StyleSheet,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

import { SecurePinKeypad } from "@/components/lock/secure-pin-keypad";
import { TextInput } from "@/components/ui/activity-text-input";
import { ThemedText } from "@/components/themed-text";
import { ScalePressable } from "@/components/ui/scale-pressable";
import {
  type AppAuthErrorCode,
  messageForAppAuthCode,
} from "@/lib/auth/app-auth-error";
import { textToBytes } from "@/lib/crypto/encoding";
import { APP_PIN_MIN_LENGTH, type PinInput } from "@/lib/crypto/pin-kek";
import { formatWait } from "@/lib/crypto/pin-lockout";
import type { LockMode, PinAttemptStatus } from "@/lib/db/kek-manager";
import { useAppLock } from "@/lib/providers/app-lock-provider";
import { getBiometricLabelCapitalized, getDefaultBiometricKind, useBiometricLabel } from "@/lib/session/biometric-label";
import { useAppServices } from "@/lib/services/app-services-context";
import { defaultLockPrefs, loadLockPrefs, type SecretKind } from "@/lib/session/lock-prefs";

import { t } from "@/lib/i18n";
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
 * ("pin_biometric"). SEC-09: the legacy fingerprint-only migration UI is gone, and the typed
 * PIN is cleared from React state as soon as it is submitted and when the screen unmounts.
 */
export default function LockScreen() {
  const colors = useColors();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const router = useRouter();
  const { kekManager } = useAppServices();
  const { unlock, isUnlocked, dbReady, lockEpoch } = useAppLock();
  const biometric = useBiometricLabel();
  const [busy, setBusy] = useState(false);
  const [lockMode, setLockMode] = useState<LockMode | null>(null);
  const [inputMode, setInputMode] = useState<"keypad" | "passphrase">("keypad");
  /** "pin" → keypad only, "passphrase" → full keyboard only, undefined → legacy toggle. null = still loading. */
  const [secretKind, setSecretKind] = useState<SecretKind | undefined | null>(null);

  useFocusEffect(
    useCallback(() => {
      let alive = true;
      void loadLockPrefs(defaultLockPrefs(Platform.OS)).then(
        (prefs) => {
          if (alive) setSecretKind(prefs.secretKind);
        },
        () => {
          if (alive) setSecretKind(undefined);
        },
      );
      return () => {
        alive = false;
      };
    }, []),
  );
  const [pin, setPin] = useState("");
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
    let alive = true;
    void (async () => {
      const status = (await kekManager.getPinAttemptStatus?.().catch(() => null)) ?? null;
      if (!alive) return;
      setAttempts(status);
      setWaitLeftMs(status?.waitMs ?? 0);
    })();
    return () => {
      alive = false;
    };
  }, [kekManager]);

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
    if (isUnlocked && dbReady) {
      router.replace("/(tabs)/chats" as Href);
    }
  }, [isUnlocked, dbReady, router]);

  // SEC-09: never leave the typed PIN in React state after leaving the lock screen.
  useEffect(() => () => setPin(""), []);

  const tryUnlock = useCallback(
    async (appPin?: PinInput) => {
      if (unlockInFlightRef.current) {
        if (appPin instanceof Uint8Array) appPin.fill(0);
        return;
      }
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
          Alert.alert(t("lock.dataErased"), messageForAppAuthCode("ATTEMPTS_EXHAUSTED"));
          router.replace("/(auth)/login" as Href);
          return;
        }
        if (appPin) await refreshAttempts();
        // Round 2: the fingerprint shortcut may have been reset / need one PIN unlock first.
        if (result.code === "BIOMETRIC_RESET" || result.code === "PIN_UPGRADE_REQUIRED") {
          setLockMode(await kekManager.getLockMode());
        }
        showUnlockAlert(result.code, biometric.capitalized);
      } finally {
        if (appPin instanceof Uint8Array) appPin.fill(0);
        unlockInFlightRef.current = false;
        setBusy(false);
      }
    },
    [unlock, router, kekManager, refreshAttempts, biometric.capitalized],
  );

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const mode = await kekManager.getLockMode();
      if (cancelled) return;
      setLockMode(mode);
      if (handledAutoUnlockEpochs.has(lockEpoch)) return;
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
  }, [kekManager, lockEpoch, tryUnlock]);

  const onTooShortPin = useCallback((minLen: number) => {
    Alert.alert(
      t("lock.invalidPinTitle"),
      t("lock.invalidPinBody", { min: minLen }),
    );
  }, []);

  const onPassphraseUnlock = () => {
    if (pin.length < APP_PIN_MIN_LENGTH) {
      onTooShortPin(APP_PIN_MIN_LENGTH);
      return;
    }
    const submittedBytes = textToBytes(pin);
    // SEC-09: the passphrase leaves React state as soon as it is converted to a wipeable buffer.
    setPin("");
    void tryUnlock(submittedBytes);
  };

  const toggleInputMode = () => {
    setPin("");
    setInputMode((prev) => (prev === "keypad" ? "passphrase" : "keypad"));
  };

  if (lockMode === null || secretKind === null) {
    return (
      <SafeAreaView style={styles.container}>
        <ActivityIndicator />
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={styles.container} testID="lock-screen">
      <ThemedText type="title">{t("lock.title")}</ThemedText>
      <ThemedText style={styles.sub}>
        {lockMode === "pin_biometric"
          ? t("lock.bodyBiometric", { biometric: biometric.label })
          : t("lock.bodyPin")}
      </ThemedText>
      {waitLeftMs > 0 ? (
        <ThemedText style={styles.warning} testID="pin-lockout-countdown">
          {t("lock.wait", { wait: formatWait(waitLeftMs) })}
        </ThemedText>
      ) : null}
      {attempts && attempts.failedCount > 0 && attempts.attemptsLeft > 0 ? (
        <ThemedText style={styles.warning} testID="pin-attempts-left">
          {attempts.attemptsLeft === 1
            ? t("lock.lastAttempt")
            : t("lock.attemptsLeft", { count: attempts.attemptsLeft })}
        </ThemedText>
      ) : null}
      {(secretKind === "pin" || (secretKind === undefined && inputMode === "keypad")) ? (
        <SecurePinKeypad
          minLength={APP_PIN_MIN_LENGTH}
          disabled={waitLeftMs > 0}
          busy={busy}
          submitTestID="pin-unlock-button"
          onSubmit={(pinBytes) => void tryUnlock(pinBytes)}
          onTooShort={onTooShortPin}
          biometricLabel={lockMode === "pin_biometric" ? biometric.label : undefined}
          onBiometricPress={lockMode === "pin_biometric" ? () => void tryUnlock() : undefined}
        />
      ) : (
        <>
          <TextInput
            style={styles.input}
            testID="lock-pin-input"
            placeholder={t("setPin.fieldAppPin", { min: APP_PIN_MIN_LENGTH })}
            secureTextEntry
            autoCapitalize="none"
            autoCorrect={false}
            editable={!busy}
            value={pin}
            onChangeText={setPin}
          />
          <ScalePressable
            style={styles.button}
            contentStyle={{ alignItems: "center" }}
            disabled={busy || waitLeftMs > 0}
            testID="pin-unlock-button"
            onPress={onPassphraseUnlock}
          >
            {busy ? (
              <View style={styles.busyRow} accessibilityLabel={t("setPin.stageSecuring")}>
                <ActivityIndicator color={colors.onTint} />
                <ThemedText style={styles.buttonText}>{t("setPin.stageSecuring")}</ThemedText>
              </View>
            ) : (
              <ThemedText style={styles.buttonText}>{t("setPin.unlock")}</ThemedText>
            )}
          </ScalePressable>
          {lockMode === "pin_biometric" ? (
            <ScalePressable
              style={styles.secondaryButton}
              disabled={busy}
              testID="biometric-unlock-button"
              onPress={() => void tryUnlock()}
            >
              <ThemedText style={styles.secondaryText}>{t("lock.unlockWith", { biometric: biometric.label })}</ThemedText>
            </ScalePressable>
          ) : null}
        </>
      )}
      {secretKind === undefined ? (
      <ScalePressable
        style={styles.modeToggle}
        disabled={busy}
        testID="lock-toggle-input-mode"
        onPress={toggleInputMode}
      >
        <ThemedText style={styles.modeToggleText}>
          {inputMode === "keypad" ? t("lock.usePassword") : t("lock.useKeypad")}
        </ThemedText>
      </ScalePressable>
      ) : null}
    </SafeAreaView>
  );
}

function showUnlockAlert(code: AppAuthErrorCode, biometricCapitalized: string = getBiometricLabelCapitalized(getDefaultBiometricKind())) {
  const title =
    code === "STRONG_BIOMETRIC_REQUIRED"
      ? t("lock.alertBiometricRequired", { Biometric: biometricCapitalized })
      : code === "NOT_ENROLLED"
        ? t("lock.alertBiometricsNotSetUp")
        : code === "PIN_REQUIRED" || code === "PIN_INVALID"
          ? t("lock.alertPinRequired")
          : code === "NATIVE_SCRYPT_UNAVAILABLE" || code === "NATIVE_ARGON2_UNAVAILABLE"
            ? t("lock.alertCantUnlockSecurely")
            : code === "DEVICE_KEY_GONE"
              ? t("lock.alertKeyGone")
              : code === "PIN_UPGRADE_REQUIRED"
                ? t("lock.alertEnterPin")
                : code === "BIOMETRIC_RESET"
                  ? t("lock.alertBiometricReset", { Biometric: biometricCapitalized })
                  : t("lock.alertFailed");
  Alert.alert(title, messageForAppAuthCode(code));
}

const createStyles = (colors: AppColorScheme) => StyleSheet.create({
  container: {
    flex: 1,
    justifyContent: "center",
    alignItems: "center",
    padding: 24,
    gap: 16,
  },
  sub: { opacity: 0.7, textAlign: "center" },
  warning: { color: colors.error, textAlign: "center", fontWeight: "600" },
  input: {
    alignSelf: "stretch",
    borderWidth: 1,
    borderColor: colors.inputBorder,
    borderRadius: 10,
    padding: 12,
    fontSize: 16,
  },
  button: {
    backgroundColor: colors.tint,
    paddingHorizontal: 32,
    paddingVertical: 14,
    borderRadius: 10,
    minWidth: 160,
    alignItems: "center",
  },
  secondaryButton: { paddingHorizontal: 24, paddingVertical: 10 },
  secondaryText: { color: colors.tint, fontWeight: "600" },
  busyRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  buttonText: { color: colors.onTint, fontWeight: "600" },
  modeToggle: { paddingHorizontal: 16, paddingVertical: 6 },
  modeToggleText: { color: colors.textSecondary, fontSize: 14 },
});
