/**
 * Settings: app lock. The app PIN is always on (required for everyone); fingerprint is an optional
 * shortcut that can be switched on/off here. Also links to Devices.
 */
import { type Href, useRouter } from "expo-router";
import React, { useCallback, useEffect, useState } from "react";
import { Alert, StyleSheet, Switch, View } from "react-native";

import { ThemedText } from "@/components/themed-text";
import { ScalePressable } from "@/components/ui/scale-pressable";
import { PIN_ATTEMPT_LIMITS, type PinAttemptLimit } from "@/lib/crypto/pin-lockout";
import type { LocalKeyProtection, LockMode } from "@/lib/db/kek-manager";
import { useAppLock } from "@/lib/providers/app-lock-provider";
import { useAppServices } from "@/lib/services/app-services-context";
import { useColors } from "@/stores/theme-store";

export function AppLockCard() {
  const router = useRouter();
  const { kekManager } = useAppServices();
  const { beginSuppressBackgroundLock, endSuppressBackgroundLock } = useAppLock();
  const colors = useColors();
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
    void load();
  }, [load]);

  const onToggle = async (on: boolean) => {
    setBusy(true);
    beginSuppressBackgroundLock();
    try {
      if (on) await kekManager.enableBiometric();
      else await kekManager.disableBiometric();
    } catch (e) {
      Alert.alert("Fingerprint", e instanceof Error ? e.message : "Could not change the fingerprint setting.");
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
      Alert.alert("Wrong-PIN limit", e instanceof Error ? e.message : "Could not change the limit.");
    } finally {
      await load();
      setBusy(false);
    }
  };

  const bioOn = mode === "pin_biometric";
  return (
    <View style={[styles.card, { backgroundColor: colors.surfaceElevated, borderColor: colors.surfaceBorder }]} testID="app-lock-card">
      <ThemedText type="subtitle" style={styles.title}>App lock & devices</ThemedText>
      <View style={styles.row}>
        <ThemedText style={styles.label}>App PIN</ThemedText>
        <ThemedText style={styles.muted} testID="app-lock-pin-state">{mode === "pin" || mode === "pin_biometric" ? "On (required)" : "Not set"}</ThemedText>
      </View>
      {protection === "software" ? (
        <ThemedText style={styles.muted} testID="app-lock-weak-protection">
          This phone has no secure hardware for keys, so your local chats are protected by your app PIN only (weaker protection). Use a long PIN.
        </ThemedText>
      ) : null}
      {canBio ? (
        <View style={styles.row}>
          <ThemedText style={styles.label}>Unlock with fingerprint</ThemedText>
          <Switch testID="app-lock-biometric-switch" value={bioOn} disabled={busy || mode === null || mode === "none"} onValueChange={(v) => void onToggle(v)} />
        </View>
      ) : null}
      {limit !== null ? (
        <View style={styles.limitBlock}>
          <View style={styles.row}>
            <ThemedText style={styles.label}>Erase data after wrong PINs</ThemedText>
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
            {`After ${limit} wrong app PINs in a row, everything Gdot Chat stores on this phone is erased (delays start at the 5th). You can get your account back with your recovery code.`}
          </ThemedText>
        </View>
      ) : null}
      {mode === "pin" || mode === "pin_biometric" ? (
        <ScalePressable testID="settings-duress-row" style={styles.row} onPress={() => router.push("/duress-pin" as Href)}>
          <ThemedText style={styles.label}>Duress PIN</ThemedText>
          <ThemedText style={styles.muted}>›</ThemedText>
        </ScalePressable>
      ) : null}
      <ScalePressable testID="settings-devices-row" style={styles.row} onPress={() => router.push("/devices" as Href)}>
        <ThemedText style={styles.label}>Your devices</ThemedText>
        <ThemedText style={styles.muted}>›</ThemedText>
      </ScalePressable>
      <ScalePressable testID="settings-link-device-row" style={styles.row} onPress={() => router.push("/link-approve" as Href)}>
        <ThemedText style={styles.label}>Link a new device</ThemedText>
        <ThemedText style={styles.muted}>›</ThemedText>
      </ScalePressable>
    </View>
  );
}

const styles = StyleSheet.create({
  card: { borderWidth: 1, borderRadius: 18, padding: 16, gap: 10 },
  title: { fontSize: 18 },
  row: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", minHeight: 36 },
  label: { flex: 1 },
  muted: { opacity: 0.65 },
  limitBlock: { gap: 4 },
  chips: { flexDirection: "row", gap: 6 },
  chip: { borderWidth: 1, borderRadius: 12, paddingHorizontal: 10, paddingVertical: 4 },
  chipOn: { backgroundColor: "#3B82F6", borderColor: "#3B82F6" },
  chipOnText: { color: "#fff", fontWeight: "600" },
});
