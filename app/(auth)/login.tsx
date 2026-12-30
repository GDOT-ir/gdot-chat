/**
 * Sign-in chooser (Phase 1 step 7). There is no password any more:
 *  - "Sign in on this phone": the account is already on this phone (session expired / app
 *    reinstalled data still here) → app lock (biometric or app PIN) → challenge login.
 *  - "Link to an existing device": this phone shows a QR, your other phone scans it (step 8).
 *  - "Recover with recovery code": 24 words or Shamir shares (+ passphrase) → app PIN → this
 *    phone replaces every old device of the account (step 10).
 *  - "Create account".
 */
import type { AppColorScheme } from "@/constants/theme";
import { useColors } from "@/stores/theme-store";
import { type Href, useRouter } from "expo-router";
import React, { useEffect, useState , useMemo } from "react";
import { ActivityIndicator, Alert, StyleSheet, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

import { ThemedText } from "@/components/themed-text";
import { ScalePressable } from "@/components/ui/scale-pressable";
import { needsAppPin, signInWithServices } from "@/lib/auth/account-flows";
import { setPendingAppPinAuth } from "@/lib/auth/pending-app-pin-auth";
import { useAppLock } from "@/lib/providers/app-lock-provider";
import { useAuth } from "@/lib/providers/auth-provider";
import { activeProfile } from "@/lib/servers/active-profile";
import { useAppServices } from "@/lib/services/app-services-context";
import { friendlyErrorMessage } from "@/lib/ui/friendly-error";

import { t } from "@/lib/i18n";
export default function LoginScreen() {
  const colors = useColors();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const router = useRouter();
  const { refresh } = useAuth();
  const { unlock, beginSuppressBackgroundLock, endSuppressBackgroundLock } = useAppLock();
  const services = useAppServices();
  const [hasLocalAccount, setHasLocalAccount] = useState<boolean | null>(null);
  const [loading, setLoading] = useState(false);

  const server = activeProfile();

  useEffect(() => {
    // A KEK means this phone holds an (encrypted) account database from before. Round 4: the app
    // lock is shared by every server profile, so this server must also have had an account here.
    void services.kekManager
      .hasKek()
      .then((has) => setHasLocalAccount(has && server.accountCreated))
      .catch(() => setHasLocalAccount(false));
  }, [services.kekManager, server.accountCreated]);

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
      Alert.alert(t("welcome.failed"), friendlyErrorMessage(e, t("serverDetail.unknownError"), "login"));
    } finally {
      endSuppressBackgroundLock();
      setLoading(false);
    }
  };

  return (
    <SafeAreaView style={styles.container}>
      <ThemedText type="title" style={styles.title}>
        {t("welcome.title")}
      </ThemedText>
      <ThemedText style={styles.sub}>
        {t("welcome.body")}
      </ThemedText>
      {hasLocalAccount === null ? <ActivityIndicator /> : null}
      {hasLocalAccount ? (
        <ScalePressable style={styles.button} contentStyle={{ alignItems: "center" }} disabled={loading} onPress={() => void onSignInHere()}>
          {loading ? (
            <View style={styles.busyRow} accessibilityLabel={t("welcome.signingIn")}>
              <ActivityIndicator color={colors.onTint} />
              <ThemedText style={styles.buttonText}>{t("welcome.signingIn")}</ThemedText>
            </View>
          ) : (
            <ThemedText style={styles.buttonText}>{t("welcome.signInHere")}</ThemedText>
          )}
        </ScalePressable>
      ) : null}
      <ScalePressable style={styles.secondary} contentStyle={{ alignItems: "center" }} onPress={() => router.push("/(auth)/link-device" as Href)}>
        <ThemedText style={styles.secondaryText}>{t("welcome.linkExisting")}</ThemedText>
      </ScalePressable>
      <ScalePressable style={styles.secondary} contentStyle={{ alignItems: "center" }} testID="login-recover"
        onPress={() => router.push("/(auth)/enter-recovery-code?mode=recover" as Href)}>
        <ThemedText style={styles.secondaryText}>{t("welcome.recover")}</ThemedText>
      </ScalePressable>
      <ScalePressable testID="login-register-link" style={styles.link} contentStyle={{ alignItems: "center" }} onPress={() => router.push("/(auth)/register" as Href)}>
        <ThemedText type="link">{t("welcome.createAccount")}</ThemedText>
      </ScalePressable>
      {/* Round 4 decision 3: the default server is pre-filled; another one can be chosen. */}
      <View style={styles.serverRow}>
        <ThemedText testID="login-server-name" style={styles.serverText} numberOfLines={1}>
          {t("welcome.server")} {server.displayName}
        </ThemedText>
        <ScalePressable testID="login-other-server" accessibilityRole="button" onPress={() => router.push("/servers" as Href)}>
          <ThemedText type="link">{t("welcome.useAnotherServer")}</ThemedText>
        </ScalePressable>
      </View>
    </SafeAreaView>
  );
}

const createStyles = (colors: AppColorScheme) => StyleSheet.create({
  container: { flex: 1, padding: 24, gap: 12 },
  title: { marginBottom: 8 },
  sub: { opacity: 0.75, marginBottom: 8 },
  button: {
    backgroundColor: colors.tint,
    padding: 14,
    borderRadius: 10,
    alignItems: "center",
    marginTop: 8,
  },
  busyRow: { flexDirection: "row", alignItems: "center", gap: 10 },
  buttonText: { color: colors.onTint, fontWeight: "600" },
  secondary: {
    borderWidth: 1,
    borderColor: colors.tint,
    padding: 14,
    borderRadius: 10,
    alignItems: "center",
  },
  secondaryText: { color: colors.tint, fontWeight: "600" },
  link: { marginTop: 16, alignItems: "center" },
  serverRow: { marginTop: 24, alignItems: "center", gap: 4 },
  serverText: { opacity: 0.7, fontSize: 14 },
});
