/**
 * Last registration step (Phase 1 step 7): the recovery code is confirmed — now lock the app
 * (round 5: the app PIN is always required, handed to set-app-pin; fingerprint is optional), create the MIK-signed account
 * and log in with the device keys. Runs once on arrival; failures can be retried or the username
 * changed without a new recovery code.
 */
import type { AppColorScheme } from "@/constants/theme";
import { useColors } from "@/stores/theme-store";
import { type Href, useRouter } from "expo-router";
import React, { useCallback, useEffect, useRef, useState , useMemo } from "react";
import { ActivityIndicator, StyleSheet, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

import { ThemedText } from "@/components/themed-text";
import { ScalePressable } from "@/components/ui/scale-pressable";
import { needsAppPin, registerWithServices, registrationErrorMessage } from "@/lib/auth/account-flows";
import { setPendingAppPinAuth } from "@/lib/auth/pending-app-pin-auth";
import {
  clearPendingRegistration,
  peekPendingRegistration,
  updatePendingRegistration,
} from "@/lib/auth/pending-registration";
import { useAppLock } from "@/lib/providers/app-lock-provider";
import { useAuth } from "@/lib/providers/auth-provider";
import { useAppServices } from "@/lib/services/app-services-context";

import { t } from "@/lib/i18n";
export default function FinishRegistrationScreen() {
  const colors = useColors();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const router = useRouter();
  const { refresh } = useAuth();
  const { unlock, beginSuppressBackgroundLock, endSuppressBackgroundLock } = useAppLock();
  const services = useAppServices();
  const [error, setError] = useState<{ message: string; usernameProblem: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const started = useRef(false);

  const run = useCallback(async () => {
    const pending = peekPendingRegistration();
    if (!pending) {
      router.replace("/(auth)/register" as Href);
      return;
    }
    updatePendingRegistration({ codeConfirmed: true });
    setBusy(true);
    setError(null);
    beginSuppressBackgroundLock();
    try {
      await registerWithServices(services, {
        username: pending.username,
        deviceName: pending.deviceName,
        recoveryEntropy: pending.recoveryEntropy,
      });
      clearPendingRegistration();
      await refresh();
      // DB open + KEK cached: mark unlocked so /lock does not prompt again.
      await unlock();
      router.replace("/lock" as Href);
    } catch (e) {
      if (needsAppPin(e)) {
        setPendingAppPinAuth({
          kind: "register",
          username: pending.username,
          deviceName: pending.deviceName,
          recoveryEntropy: pending.recoveryEntropy.slice(),
        });
        router.replace("/(auth)/set-app-pin" as Href);
        return;
      }
      const status = (e as { status?: unknown })?.status;
      setError({ message: registrationErrorMessage(e), usernameProblem: status === 409 || status === 400 });
    } finally {
      endSuppressBackgroundLock();
      setBusy(false);
    }
  }, [beginSuppressBackgroundLock, endSuppressBackgroundLock, refresh, router, services, unlock]);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void run();
  }, [run]);

  return (
    <SafeAreaView style={styles.container}>
      <ThemedText type="title" style={styles.title}>
        {t("finishReg.title")}
      </ThemedText>
      {busy ? (
        <View style={styles.busyRow} accessibilityLabel={t("finishReg.a11y")}>
          <ActivityIndicator />
          <ThemedText>{t("finishReg.protecting")}</ThemedText>
        </View>
      ) : null}
      {error ? (
        <>
          <ThemedText style={styles.error}>{error.message}</ThemedText>
          {error.usernameProblem ? (
            <ScalePressable style={styles.button} contentStyle={{ alignItems: "center" }} onPress={() => router.replace("/(auth)/register" as Href)}>
              <ThemedText style={styles.buttonText}>{t("finishReg.chooseAnother")}</ThemedText>
            </ScalePressable>
          ) : (
            <ScalePressable style={styles.button} contentStyle={{ alignItems: "center" }} onPress={() => void run()}>
              <ThemedText style={styles.buttonText}>{t("finishReg.tryAgain")}</ThemedText>
            </ScalePressable>
          )}
        </>
      ) : null}
    </SafeAreaView>
  );
}

const createStyles = (colors: AppColorScheme) => StyleSheet.create({
  container: { flex: 1, padding: 24, gap: 12 },
  title: { marginBottom: 8 },
  busyRow: { flexDirection: "row", alignItems: "center", gap: 10 },
  error: { color: colors.error },
  button: {
    backgroundColor: colors.tint,
    padding: 14,
    borderRadius: 10,
    alignItems: "center",
    marginTop: 8,
  },
  buttonText: { color: colors.onTint, fontWeight: "600" },
});
