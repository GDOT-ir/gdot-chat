/**
 * Settings: app lock. The app PIN is always on (required for everyone); fingerprint is an optional
 * shortcut that can be switched on/off here. Also links to Devices.
 */
import { WhatsThis } from "@/components/whats-this";
import type { AppColorScheme } from "@/constants/theme";
import { type Href, useRouter } from "expo-router";
import React, { useCallback, useEffect, useState , useMemo } from "react";
import { Alert, StyleSheet, Switch, View } from "react-native";

import { ThemedText } from "@/components/themed-text";
import { ScalePressable } from "@/components/ui/scale-pressable";
import { PIN_ATTEMPT_LIMITS, type PinAttemptLimit } from "@/lib/crypto/pin-lockout";
import type { LocalKeyProtection, LockMode } from "@/lib/db/kek-manager";
import { useAppLock } from "@/lib/providers/app-lock-provider";
import {
  idleLockLabel,
  IDLE_LOCK_OPTIONS_MS,
  LOCK_TIMEOUT_OPTIONS_MS,
  lockTimeoutLabel,
} from "@/lib/session/lock-prefs";
import { useAppServices } from "@/lib/services/app-services-context";
import { useColors } from "@/stores/theme-store";
import { friendlyErrorMessage } from "@/lib/ui/friendly-error";

import { t } from "@/lib/i18n";
export function AppLockCard() {
  const router = useRouter();
  const { kekManager } = useAppServices();
  const { beginSuppressBackgroundLock, endSuppressBackgroundLock, lockPrefs, setLockPrefs } = useAppLock();
  const colors = useColors();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const [mode, setMode] = useState<LockMode | null>(null);
  const [canBio, setCanBio] = useState(false);
  const [busy, setBusy] = useState(false);
  const [protection, setProtection] = useState<LocalKeyProtection | null>(null);
  const [limit, setLimit] = useState<PinAttemptLimit | null>(null);

  const load = useCallback(async () => {
    setMode(await kekManager.getLockMode());
    setCanBio(await kekManager.canUseBiometric().catch(() => false));
    setProtection((await kekManager.getLocalKeyProtection?.().catch(() => null)) ?? null);
    setLimit((await kekManager.getPinAttemptLimit?.().catch(() => null)) ?? null);
  }, [kekManager]);

  useEffect(() => {
    let alive = true;
    void (async () => {
      const nextMode = await kekManager.getLockMode();
      const nextBio = await kekManager.canUseBiometric().catch(() => false);
      const nextProtection = (await kekManager.getLocalKeyProtection?.().catch(() => null)) ?? null;
      const nextLimit = (await kekManager.getPinAttemptLimit?.().catch(() => null)) ?? null;
      if (!alive) return;
      setMode(nextMode);
      setCanBio(nextBio);
      setProtection(nextProtection);
      setLimit(nextLimit);
    })();
    return () => {
      alive = false;
    };
  }, [kekManager]);

  const onToggle = async (on: boolean) => {
    setBusy(true);
    beginSuppressBackgroundLock();
    try {
      if (on) await kekManager.enableBiometric();
      else await kekManager.disableBiometric();
    } catch (e) {
      Alert.alert(t("appLock.fingerprintTitle"), friendlyErrorMessage(e, t("appLock.fingerprintFailed"), "app-lock-card"));
    } finally {
      endSuppressBackgroundLock();
      await load();
      setBusy(false);
    }
  };

  const onLimit = async (n: PinAttemptLimit) => {
    setBusy(true);
    try {
      await kekManager.setPinAttemptLimit(n);
    } catch (e) {
      Alert.alert(t("appLock.limitTitle"), friendlyErrorMessage(e, t("appLock.limitFailed"), "app-lock-card"));
    } finally {
      await load();
      setBusy(false);
    }
  };

  const bioOn = mode === "pin_biometric";
  return (
    <View style={[styles.card, { backgroundColor: colors.surfaceElevated, borderColor: colors.surfaceBorder }]} testID="app-lock-card">
      <ThemedText type="subtitle" style={styles.title}>{t("appLock.title")}</ThemedText>
      <View style={styles.row}>
        <ThemedText style={styles.label}>{t("backupCreate.appPin")}</ThemedText>
        <ThemedText style={styles.muted} testID="app-lock-pin-state">{mode === "pin" || mode === "pin_biometric" ? t("appLock.onRequired") : t("appLock.notSet")}</ThemedText>
      </View>
      {protection === "software" ? (
        <ThemedText style={styles.muted} testID="app-lock-weak-protection">
          {t("appLock.noSecureHardware")}
        </ThemedText>
      ) : null}
      {canBio ? (
        <View style={styles.row}>
          <ThemedText style={styles.label}>{t("appLock.unlockFingerprint")}</ThemedText>
          <Switch testID="app-lock-biometric-switch" value={bioOn} disabled={busy || mode === null || mode === "none"} onValueChange={(v) => void onToggle(v)} />
        </View>
      ) : null}
      {limit !== null ? (
        <View style={styles.limitBlock}>
          <View style={[styles.row, styles.limitRow]} testID="app-lock-limit-row">
            <ThemedText style={[styles.label, styles.limitLabel]}>{t("appLock.eraseAfterWrong")}</ThemedText>
            <View style={styles.chips}>
              {PIN_ATTEMPT_LIMITS.map((n) => (
                <ScalePressable
                  key={n}
                  testID={`app-lock-limit-${n}`}
                  accessibilityState={{ selected: limit === n }}
                  disabled={busy}
                  style={[styles.chip, { borderColor: colors.surfaceBorder }, limit === n && styles.chipOn]}
                  onPress={() => void onLimit(n)}
                >
                  <ThemedText style={limit === n ? styles.chipOnText : undefined}>{String(n)}</ThemedText>
                </ScalePressable>
              ))}
            </View>
          </View>
          <ThemedText style={styles.muted} testID="app-lock-limit-note">
            {t("appLock.eraseAfterWrongBody", { limit: limit })}
          </ThemedText>
        </View>
      ) : null}
      {lockPrefs ? (
        <View style={styles.limitBlock} testID="auto-lock-settings">
          <ThemedText style={styles.label}>{t("appLock.lockOnLeave")}</ThemedText>
          <View style={styles.chips}>
            {LOCK_TIMEOUT_OPTIONS_MS.map((ms) => (
              <ScalePressable
                key={ms}
                testID={`auto-lock-timeout-${ms}`}
                accessibilityState={{ selected: lockPrefs.timeoutMs === ms }}
                style={[styles.chip, { borderColor: colors.surfaceBorder }, lockPrefs.timeoutMs === ms && styles.chipOn]}
                onPress={() => void setLockPrefs({ timeoutMs: ms })}
              >
                <ThemedText style={lockPrefs.timeoutMs === ms ? styles.chipOnText : undefined}>{lockTimeoutLabel(ms)}</ThemedText>
              </ScalePressable>
            ))}
          </View>
          <ThemedText style={styles.muted}>
            {t("appLock.lockOnLeaveBody")}
          </ThemedText>
          <ThemedText style={styles.label}>{t("appLock.lockIdle")}</ThemedText>
          <View style={styles.chips}>
            {IDLE_LOCK_OPTIONS_MS.map((ms) => (
              <ScalePressable
                key={ms}
                testID={`auto-lock-idle-${ms}`}
                accessibilityState={{ selected: lockPrefs.idleMs === ms }}
                style={[styles.chip, { borderColor: colors.surfaceBorder }, lockPrefs.idleMs === ms && styles.chipOn]}
                onPress={() => void setLockPrefs({ idleMs: ms })}
              >
                <ThemedText style={lockPrefs.idleMs === ms ? styles.chipOnText : undefined}>{idleLockLabel(ms)}</ThemedText>
              </ScalePressable>
            ))}
          </View>
          <View style={styles.row}>
            <ThemedText style={styles.label}>{t("appLock.hideSwitcher")}</ThemedText>
            <Switch testID="privacy-switcher-switch" value={lockPrefs.hideInSwitcher} onValueChange={(v) => void setLockPrefs({ hideInSwitcher: v })} />
          </View>
          <View style={styles.row}>
            <ThemedText style={styles.label}>{t("appLock.blockScreenshots")}</ThemedText>
            <Switch testID="privacy-screenshots-switch" value={lockPrefs.screenSecurity} onValueChange={(v) => void setLockPrefs({ screenSecurity: v })} />
          </View>
          <ThemedText style={styles.muted}>
            {t("appLock.blockScreenshotsBody")}
          </ThemedText>
        </View>
      ) : null}
      {mode === "pin" || mode === "pin_biometric" ? (
        <ScalePressable testID="settings-change-pin-row" style={styles.row} contentStyle={styles.rowContent} onPress={() => router.push("/change-pin" as Href)}>
          <ThemedText style={styles.label}>{t("nav.changePin")}</ThemedText>
          <ThemedText style={styles.muted}>›</ThemedText>
        </ScalePressable>
      ) : null}
      {mode === "pin" || mode === "pin_biometric" ? (
        <ScalePressable testID="settings-duress-row" style={styles.row} contentStyle={styles.rowContent} onPress={() => router.push("/duress-pin" as Href)}>
          <ThemedText style={styles.label}>{t("nav.duressPin")}</ThemedText>
          <ThemedText style={styles.muted}>›</ThemedText>
        </ScalePressable>
      ) : null}
      {mode === "pin" || mode === "pin_biometric" ? (
        <WhatsThis
          testID="settings-duress-help"
          text={t("appLock.duressHelp")}
        />
      ) : null}
      <ScalePressable testID="settings-devices-row" style={styles.row} contentStyle={styles.rowContent} onPress={() => router.push("/devices" as Href)}>
        <ThemedText style={styles.label}>{t("nav.devices")}</ThemedText>
        <ThemedText style={styles.muted}>›</ThemedText>
      </ScalePressable>
      <ScalePressable testID="settings-link-device-row" style={styles.row} contentStyle={styles.rowContent} onPress={() => router.push("/link-approve" as Href)}>
        <ThemedText style={styles.label}>{t("nav.linkNewDevice")}</ThemedText>
        <ThemedText style={styles.muted}>›</ThemedText>
      </ScalePressable>
    </View>
  );
}

const createStyles = (colors: AppColorScheme) => StyleSheet.create({
  card: { borderWidth: 1, borderRadius: 18, padding: 16, gap: 10 },
  title: { fontSize: 18 },
  row: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", minHeight: 36 },
  rowContent: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", minHeight: 36, gap: 8, minWidth: 0 },
  label: { flex: 1, minWidth: 0 },
  limitRow: { flexWrap: "wrap", gap: 8 },
  limitLabel: { flexGrow: 1, flexShrink: 1, flexBasis: 140, minWidth: 0 },
  muted: { opacity: 0.65 },
  limitBlock: { gap: 4 },
  chips: { flexDirection: "row", flexWrap: "wrap", flexShrink: 1, minWidth: 0, maxWidth: "100%", gap: 6 },
  chip: { maxWidth: "100%", borderWidth: 1, borderRadius: 12, paddingHorizontal: 10, paddingVertical: 4 },
  chipOn: { backgroundColor: colors.tint, borderColor: colors.tint },
  chipOnText: { color: colors.onTint, fontWeight: "600" },
});
