/**
 * Link this (new) phone to an existing account (Phase 1 step 8). The NEW phone shows the QR;
 * the existing phone scans it (Settings → Link a new device). Steps:
 *   1. app lock — the required PIN or password (biometrics are offered afterwards as an optional step);
 *   2. QR + an 8-digit check code both phones show; we poll for the approval;
 *   3. done — ACTIVE now (instant approval) or PENDING until a time shown here (the account's waiting time, 48 h by default; any of your
 *      other devices can cancel it meanwhile).
 */
import type { AppColorScheme } from "@/constants/theme";
import { useColors } from "@/stores/theme-store";
import { type Href, useRouter } from "expo-router";
import React, { useCallback, useEffect, useRef, useState , useMemo } from "react";
import { ActivityIndicator, Alert, ScrollView, StyleSheet, View } from "react-native";
import QRCode from "react-native-qrcode-svg";
import { SafeAreaView } from "react-native-safe-area-context";

import { TextInput } from "@/components/ui/activity-text-input";
import { ThemedText } from "@/components/themed-text";
import { ScalePressable } from "@/components/ui/scale-pressable";
import { completeLinkWithServices, pollLinkWithServices, startLinkWithServices } from "@/lib/auth/link-flows";
import { APP_PIN_MIN_LENGTH, validateAppPin } from "@/lib/crypto/pin-kek";
import { DeviceLinkError, type CompletedLink, type StartedLink } from "@/lib/identity/device-linking";
import { defaultDeviceName, formatActivation } from "@/lib/identity/device-name";
import { useAppLock } from "@/lib/providers/app-lock-provider";
import { useAuth } from "@/lib/providers/auth-provider";
import { useAppServices } from "@/lib/services/app-services-context";
import { useBiometricLabel } from "@/lib/session/biometric-label";
import { detectSecretKind, saveSecretKind } from "@/lib/session/lock-prefs";
import { friendlyErrorMessage } from "@/lib/ui/friendly-error";

import { t } from "@/lib/i18n";
const LINK_POLL_MS = 2000;

type Step = "pin" | "qr" | "expired" | "done";

export default function LinkDeviceScreen() {
  const colors = useColors();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const router = useRouter();
  const services = useAppServices();
  const { refresh } = useAuth();
  const { unlock, beginSuppressBackgroundLock, endSuppressBackgroundLock } = useAppLock();
  const [step, setStep] = useState<Step>("pin");
  const [pin, setPin] = useState("");
  const [confirm, setConfirm] = useState("");
  const biometric = useBiometricLabel();
  /** True when this phone had no app lock before linking started (a new PIN / password was created). */
  const createdNewKekRef = useRef<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [renderedAt] = useState(() => Date.now());
  const [started, setStarted] = useState<StartedLink | null>(null);
  const [status, setStatus] = useState<"waiting" | "cosign_pending">("waiting");
  const [done, setDone] = useState<CompletedLink | null>(null);
  const pollingRef = useRef(false);
  const deviceName = useRef(defaultDeviceName()).current;


  const begin = useCallback(
    async (appPin: string) => {
      setBusy(true);
      beginSuppressBackgroundLock();
      try {
        if (createdNewKekRef.current === null) {
          createdNewKekRef.current = !(await services.kekManager.hasKek().catch(() => false));
        }
        // Biometrics are offered on the separate optional step after linking, never enabled here.
        const s = await startLinkWithServices(services, { appPin, enableBiometric: false, deviceName });
        if (createdNewKekRef.current) {
          await saveSecretKind(detectSecretKind(appPin)).catch(() => undefined);
        }
        setStarted(s);
        setStatus("waiting");
        setStep("qr");
      } catch (e) {
        Alert.alert(t("linkDevice.startFailed"), friendlyErrorMessage(e, t("finishReg.tryAgain"), "link-device"));
      } finally {
        endSuppressBackgroundLock();
        setBusy(false);
      }
    },
    [services, deviceName, beginSuppressBackgroundLock, endSuppressBackgroundLock],
  );

  const onStart = () => {
    try {
      validateAppPin(pin);
    } catch (e) {
      Alert.alert(t("setPin.invalidTitle"), friendlyErrorMessage(e, t("setPin.invalidBody"), "link-device"));
      return;
    }
    if (pin !== confirm) {
      Alert.alert(t("setPin.mismatchTitle"), t("setPin.mismatchBody"));
      return;
    }
    void begin(pin);
  };

  // Poll for the approval while the QR is shown.
  useEffect(() => {
    if (step !== "qr" || !started) return;
    let stopped = false;
    const tick = async () => {
      if (stopped || pollingRef.current) return;
      pollingRef.current = true;
      try {
        const outcome = await pollLinkWithServices(services, started);
        if (stopped) return;
        if (outcome.status === "approved") {
          stopped = true;
          setBusy(true);
          beginSuppressBackgroundLock();
          try {
            const result = await completeLinkWithServices(services, started, outcome);
            setDone(result);
            setStep("done");
          } catch (e) {
            Alert.alert(t("linkDevice.failed"), friendlyErrorMessage(e, t("finishReg.tryAgain"), "link-device"));
            setStep("expired");
          } finally {
            endSuppressBackgroundLock();
            setBusy(false);
          }
          return;
        }
        setStatus(outcome.status);
      } catch (e) {
        if (e instanceof DeviceLinkError && e.code === "EXPIRED") {
          stopped = true;
          setStep("expired");
        }
        // Network hiccups: keep polling.
      } finally {
        pollingRef.current = false;
      }
    };
    void tick();
    const h = setInterval(() => void tick(), LINK_POLL_MS);
    return () => {
      stopped = true;
      clearInterval(h);
    };
  }, [step, started, services, beginSuppressBackgroundLock, endSuppressBackgroundLock]);

  const onContinue = async () => {
    setBusy(true);
    try {
      await refresh();
      await unlock(); // DB open + KEK cached
      setPin("");
      setConfirm("");
      // Straight into the app, after the optional biometrics step when the phone supports it.
      const eligible = await services.kekManager.canUseBiometric().catch(() => false);
      router.replace((eligible ? "/enable-biometrics?next=%2F(tabs)%2Fchats" : "/(tabs)/chats") as Href);
    } finally {
      setBusy(false);
    }
  };

  if (step === "pin") {
    return (
      <SafeAreaView style={styles.container}>
        <ScrollView contentContainerStyle={styles.scroll}>
          <ThemedText type="title">{t("linkDevice.title")}</ThemedText>
          <ThemedText style={styles.sub}>
            {t("linkDevice.intro", { min: APP_PIN_MIN_LENGTH, biometric: biometric.label })}
          </ThemedText>
          <TextInput style={styles.input} placeholder={t("setPin.fieldPinOrPassword", { min: APP_PIN_MIN_LENGTH })} secureTextEntry autoCapitalize="none" autoCorrect={false} editable={!busy} value={pin} onChangeText={setPin} />
          <TextInput style={styles.input} placeholder={t("setPin.confirmPlaceholder")} secureTextEntry autoCapitalize="none" autoCorrect={false} editable={!busy} value={confirm} onChangeText={setConfirm} />
          <ScalePressable style={styles.button} contentStyle={{ alignItems: "center" }} disabled={busy} onPress={onStart}>
            {busy ? <ActivityIndicator color={colors.onTint} accessibilityLabel={t("linkDevice.preparing")} /> : <ThemedText style={styles.buttonText}>{t("linkDevice.showCode")}</ThemedText>}
          </ScalePressable>
        </ScrollView>
      </SafeAreaView>
    );
  }

  if (step === "qr" && started) {
    return (
      <SafeAreaView style={styles.container}>
        <ScrollView contentContainerStyle={styles.scroll}>
          <ThemedText type="title">{t("linkDevice.scanTitle")}</ThemedText>
          <ThemedText style={styles.sub}>
            {t("linkDevice.scanBody")}
          </ThemedText>
          <View style={styles.qrBox} testID="link-qr">
            <QRCode value={started.qr} size={240} />
          </View>
          <ThemedText type="subtitle" style={styles.code} testID="link-safety-code">
            {started.safetyCode}
          </ThemedText>
          <ThemedText style={styles.sub}>{t("linkDevice.calledName", { name: started.deviceName })}</ThemedText>
          <View style={styles.busyRow}>
            <ActivityIndicator />
            <ThemedText>{status === "cosign_pending" ? t("linkDevice.waitingSecond") : t("linkDevice.waitingApproval")}</ThemedText>
          </View>
          <ThemedText style={styles.hint}>{t("linkDevice.expiresAt", { time: new Date(started.expiresAt).toLocaleTimeString() })}</ThemedText>
        </ScrollView>
      </SafeAreaView>
    );
  }

  if (step === "expired") {
    return (
      <SafeAreaView style={styles.container}>
        <ThemedText type="title">{t("linkDevice.expiredTitle")}</ThemedText>
        <ThemedText style={styles.sub}>{t("linkDevice.expiredBody")}</ThemedText>
        <ScalePressable style={styles.button} contentStyle={{ alignItems: "center" }} disabled={busy} onPress={() => void begin(pin)}>
          <ThemedText style={styles.buttonText}>{t("linkDevice.newCode")}</ThemedText>
        </ScalePressable>
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={styles.container}>
      <ThemedText type="title">{done?.state === "PENDING" ? t("linkDevice.linkedPending") : t("linkDevice.linked")}</ThemedText>
      {done?.state === "PENDING" && done.activatesAt ? (
        <ThemedText style={styles.sub} testID="link-pending-notice">
          {t("linkDevice.pendingBody", { date: formatActivation(done.activatesAt), wait: formatWaitHours(done.pendingWindowHours ?? Math.max(1, Math.round((done.activatesAt - renderedAt) / 3_600_000))) })}
        </ThemedText>
      ) : (
        <ThemedText style={styles.sub}>{t("linkDevice.activeBody")}</ThemedText>
      )}
      <ScalePressable style={styles.button} contentStyle={{ alignItems: "center" }} disabled={busy} onPress={() => void onContinue()}>
        <ThemedText style={styles.buttonText}>{t("register.continue")}</ThemedText>
      </ScalePressable>
    </SafeAreaView>
  );
}

/** "1 hour" / "N hours" for the signed waiting period (P2-17). */
export function formatWaitHours(hours: number): string {
  return hours + " " + (hours === 1 ? "hour" : "hours");
}

const createStyles = (colors: AppColorScheme) => StyleSheet.create({
  container: { flex: 1, padding: 24 },
  scroll: { gap: 12, paddingBottom: 32 },
  sub: { opacity: 0.75 },
  hint: { opacity: 0.6, fontSize: 13 },
  input: { borderWidth: 1, borderColor: colors.inputBorder, borderRadius: 10, padding: 12, fontSize: 16 },
  button: { backgroundColor: colors.tint, padding: 14, borderRadius: 10, alignItems: "center", marginTop: 8 },
  buttonText: { color: colors.onTint, fontWeight: "600" },
  busyRow: { flexDirection: "row", alignItems: "center", gap: 10 },
  qrBox: { alignSelf: "center", padding: 16, backgroundColor: colors.qrBackground, borderRadius: 12 },
  code: { textAlign: "center", letterSpacing: 4 },
});
