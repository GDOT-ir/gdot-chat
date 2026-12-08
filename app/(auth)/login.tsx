/**
 * Sign-in chooser (Phase 1 step 7). There is no password any more:
 *  - "Sign in on this phone": the account is already on this phone (session expired / app
 *    reinstalled data still here) → app lock (biometric or app PIN) → challenge login.
 *  - "Link to an existing device": this phone shows a QR, your other phone scans it (step 8).
 *  - "Recover with recovery code": 24 words or Shamir shares (+ passphrase) → app PIN → this
 *    phone replaces every old device of the account (step 10).
 *  - "Create account".
 */
import { type Href, useRouter } from "expo-router";
import React, { useEffect, useState } from "react";
import { ActivityIndicator, Alert, StyleSheet, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

import { ThemedText } from "@/components/themed-text";
import { ScalePressable } from "@/components/ui/scale-pressable";
import { needsAppPin, signInWithServices } from "@/lib/auth/account-flows";
import { setPendingAppPinAuth } from "@/lib/auth/pending-app-pin-auth";
import { useAppLock } from "@/lib/providers/app-lock-provider";
import { useAuth } from "@/lib/providers/auth-provider";
import { useAppServices } from "@/lib/services/app-services-context";

export default function LoginScreen() {
  const router = useRouter();
  const { refresh } = useAuth();
  const { unlock, beginSuppressBackgroundLock, endSuppressBackgroundLock } = useAppLock();
  const services = useAppServices();
  const [hasLocalAccount, setHasLocalAccount] = useState<boolean | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    // A KEK means this phone holds an (encrypted) account database from before.
    void services.kekManager
      .hasKek()
      .then(setHasLocalAccount)
      .catch(() => setHasLocalAccount(false));
  }, [services.kekManager]);

  const onSignInHere = async () => {
    setLoading(true);
    beginSuppressBackgroundLock();
    try {
      await signInWithServices(services);
      await refresh();
      await unlock();
      router.replace("/lock" as Href);
    } catch (e) {
      if (needsAppPin(e)) {
        setPendingAppPinAuth({ kind: "signin" });
        router.push("/(auth)/set-app-pin" as Href);
        return;
      }
      Alert.alert("Sign-in failed", e instanceof Error ? e.message : "Unknown error");
    } finally {
      endSuppressBackgroundLock();
      setLoading(false);
    }
  };

  return (
    <SafeAreaView style={styles.container}>
      <ThemedText type="title" style={styles.title}>
        Welcome
      </ThemedText>
      <ThemedText style={styles.sub}>
        Your account lives on your phones — no password. Choose how to continue.
      </ThemedText>
      {hasLocalAccount === null ? <ActivityIndicator /> : null}
      {hasLocalAccount ? (
        <ScalePressable style={styles.button} disabled={loading} onPress={() => void onSignInHere()}>
          {loading ? (
            <View style={styles.busyRow} accessibilityLabel="Signing in…">
              <ActivityIndicator color="#fff" />
              <ThemedText style={styles.buttonText}>Signing in…</ThemedText>
            </View>
          ) : (
            <ThemedText style={styles.buttonText}>Sign in on this phone</ThemedText>
          )}
        </ScalePressable>
      ) : null}
      <ScalePressable style={styles.secondary} onPress={() => router.push("/(auth)/link-device" as Href)}>
        <ThemedText style={styles.secondaryText}>Link to an existing device</ThemedText>
      </ScalePressable>
      <ScalePressable style={styles.secondary} testID="login-recover"
        onPress={() => router.push("/(auth)/enter-recovery-code?mode=recover" as Href)}>
        <ThemedText style={styles.secondaryText}>Recover with recovery code</ThemedText>
      </ScalePressable>
      <ScalePressable style={styles.link} onPress={() => router.push("/(auth)/register" as Href)}>
        <ThemedText type="link">Create account</ThemedText>
      </ScalePressable>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, padding: 24, gap: 12 },
  title: { marginBottom: 8 },
  sub: { opacity: 0.75, marginBottom: 8 },
  button: {
    backgroundColor: "#3B82F6",
    padding: 14,
    borderRadius: 10,
    alignItems: "center",
    marginTop: 8,
  },
  busyRow: { flexDirection: "row", alignItems: "center", gap: 10 },
  buttonText: { color: "#fff", fontWeight: "600" },
  secondary: {
    borderWidth: 1,
    borderColor: "#3B82F6",
    padding: 14,
    borderRadius: 10,
    alignItems: "center",
  },
  secondaryText: { color: "#3B82F6", fontWeight: "600" },
  link: { marginTop: 16, alignItems: "center" },
});
