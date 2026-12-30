/**
 * Optional step right after setting up a new PIN or password (signup, recovery, device linking):
 * offer the fingerprint / Face ID shortcut when the phone supports strong, hardware-backed
 * biometrics. The PIN or password always stays as the fallback. Skipping leaves biometrics off.
 */
import { type Href, useLocalSearchParams, useRouter } from "expo-router";
import React, { useMemo, useState } from "react";
import { ActivityIndicator, StyleSheet, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

import type { AppColorScheme } from "@/constants/theme";
import { ThemedText } from "@/components/themed-text";
import { ScalePressable } from "@/components/ui/scale-pressable";
import { useAppLock } from "@/lib/providers/app-lock-provider";
import { useBiometricLabel } from "@/lib/session/biometric-label";
import { useAppServices } from "@/lib/services/app-services-context";
import { useColors } from "@/stores/theme-store";

const DEFAULT_NEXT = "/(tabs)/chats";
/** Only these internal destinations may follow this step. */
const ALLOWED_NEXT: readonly string[] = ["/(tabs)/chats", "/backup-restore?fresh=1"];

export function safeEnableBiometricsNext(next: unknown): string {
  const value = Array.isArray(next) ? next[0] : next;
  if (typeof value !== "string") return DEFAULT_NEXT;
  let decoded = value;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    return DEFAULT_NEXT;
  }
  if (ALLOWED_NEXT.includes(value)) return value;
  return ALLOWED_NEXT.includes(decoded) ? decoded : DEFAULT_NEXT;
}

export default function EnableBiometricsScreen() {
  const colors = useColors();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const router = useRouter();
  const params = useLocalSearchParams<{ next?: string | string[] }>();
  const { kekManager } = useAppServices();
  const { beginSuppressBackgroundLock, endSuppressBackgroundLock } = useAppLock();
  const biometric = useBiometricLabel();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const next = safeEnableBiometricsNext(params.next);

  const finish = () => router.replace(next as Href);

  const onEnable = async () => {
    if (busy) return;
    setBusy(true);
    setNotice(null);
    beginSuppressBackgroundLock();
    try {
      await kekManager.enableBiometric();
      finish();
    } catch {
      // Cancelled or failed: continue without biometrics; the PIN / password still unlocks.
      setNotice(`${biometric.capitalized} was not turned on. You can turn it on later in Settings.`);
      finish();
    } finally {
      endSuppressBackgroundLock();
      setBusy(false);
    }
  };

  return (
    <SafeAreaView style={styles.container} testID="enable-biometrics-screen">
      <View style={styles.card}>
        <ThemedText type="title" style={styles.title}>{`Enable ${biometric.label}?`}</ThemedText>
        <ThemedText style={styles.sub}>
          {`Unlock faster with ${biometric.label}. Your PIN or password always stays as the fallback, so you can still unlock if ${biometric.label} is unavailable.`}
        </ThemedText>
        {notice ? (
          <ThemedText style={styles.notice} testID="enable-biometrics-notice">{notice}</ThemedText>
        ) : null}
        <ScalePressable
          style={styles.button}
          contentStyle={{ alignItems: "center" }}
          disabled={busy}
          testID="enable-biometrics-enable"
          accessibilityRole="button"
          onPress={() => void onEnable()}
        >
          {busy ? <ActivityIndicator color={colors.onTint} /> : <ThemedText style={styles.buttonText}>{`Enable ${biometric.label}`}</ThemedText>}
        </ScalePressable>
        <ScalePressable
          style={styles.secondaryButton}
          contentStyle={{ alignItems: "center" }}
          disabled={busy}
          testID="enable-biometrics-skip"
          accessibilityRole="button"
          onPress={finish}
        >
          <ThemedText style={styles.secondaryText}>Skip for now</ThemedText>
        </ScalePressable>
      </View>
    </SafeAreaView>
  );
}

const createStyles = (colors: AppColorScheme) => StyleSheet.create({
  container: { flex: 1, justifyContent: "center", padding: 24, backgroundColor: colors.background },
  card: { gap: 14 },
  title: { marginBottom: 4 },
  sub: { color: colors.textSecondary },
  notice: { color: colors.warning },
  button: { backgroundColor: colors.tint, padding: 14, borderRadius: 10, alignItems: "center", marginTop: 8 },
  buttonText: { color: colors.onTint, fontWeight: "600" },
  secondaryButton: { padding: 12, borderRadius: 10, alignItems: "center", borderWidth: 1, borderColor: colors.surfaceBorder },
  secondaryText: { color: colors.tint, fontWeight: "600" },
});
