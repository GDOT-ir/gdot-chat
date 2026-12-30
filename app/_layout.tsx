import "@/lib/polyfills";
import { AppErrorBoundary } from "@/components/telemetry/app-error-boundary";
import { installGlobalCrashHandler } from "@/lib/telemetry/crash-reporter";
import { useFonts } from "expo-font";
import * as SplashScreen from "expo-splash-screen";
import { Stack, ThemeProvider } from "expo-router";
import { StatusBar } from "expo-status-bar";
import React, { useEffect, useMemo, useState } from "react";
import { Platform } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { KeyboardProvider } from "react-native-keyboard-controller";
import { ReduceMotion, ReducedMotionConfig } from "react-native-reanimated";
import { useLighterMode } from "@/lib/ui/lighter-mode";

import { AppGate } from "@/components/app-gate";
import { HardwareKeyWarning } from "@/components/identity/hardware-key-warning";
import { SafeRouteBridge } from "@/components/navigation/safe-route-bridge";
import { ServerTrustGate } from "@/components/servers/server-trust-gate";
import { buildNavigationTheme } from "@/constants/theme";
import { httpFetch } from "@/lib/api/http-fetch";
import { checkServerMinVersionOnce } from "@/lib/app-gate/server-min-version";
import { API_BASE_URL, CLIENT_VERSION, KT_PUBLIC_KEY_BASE64 } from "@/lib/config";
import { ensureLocaleLoaded, resolveLocale, setActiveCalendarPreference, setActiveDigitsPreference, syncRtlDirection, useI18n } from "@/lib/i18n";
import { appHardwareKeys } from "@/lib/identity/app-hardware-keys";
import { AppLockProvider } from "@/lib/providers/app-lock-provider";
import { AuthProvider } from "@/lib/providers/auth-provider";
import { SyncProvider } from "@/lib/providers/sync-provider";
import { AppServicesProvider } from "@/lib/services/app-services-context";
import { useSettingsStore } from "@/stores/settings-store";
import { useColors, useThemeStore } from "@/stores/theme-store";
import { useColorScheme } from "@/hooks/use-color-scheme";
import { useSyncSystemBackground } from "@/hooks/use-sync-system-background";

export const unstable_settings = {
  initialRouteName: "index",
};

function ThemeInitializer({ children }: { children: React.ReactNode }) {
  const initializeTheme = useThemeStore((state) => state.initializeTheme);
  const setSystemMode = useThemeStore((state) => state.setSystemMode);
  const systemScheme = useColorScheme();
  const languagePreference = useSettingsStore((state) => state.languagePreference);
  const calendarPreference = useSettingsStore((state) => state.calendarPreference);
  const digitsPreference = useSettingsStore((state) => state.digitsPreference);

  useFonts({
    "Vazirmatn-Regular": require("@/assets/fonts/Vazirmatn-Regular.ttf"),
    "Vazirmatn-Bold": require("@/assets/fonts/Vazirmatn-Bold.ttf"),
  });

  useEffect(() => {
    void initializeTheme();
  }, [initializeTheme]);

  useEffect(() => {
    const mode: "light" | "dark" = systemScheme === "dark" ? "dark" : "light";
    setSystemMode(mode);
  }, [systemScheme, setSystemMode]);

  const [localeReady, setLocaleReady] = useState(() => resolveLocale(languagePreference) === "en");

  useEffect(() => {
    let cancelled = false;
    const resolved = resolveLocale(languagePreference);
    syncRtlDirection(resolved);
    void ensureLocaleLoaded(resolved)
      .catch(() => undefined)
      .finally(() => {
        if (!cancelled) {
          setLocaleReady(true);
          void SplashScreen.hideAsync().catch(() => undefined);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [languagePreference]);

  useEffect(() => {
    setActiveCalendarPreference(calendarPreference);
    setActiveDigitsPreference(digitsPreference);
  }, [calendarPreference, digitsPreference]);

  if (!localeReady) return null;
  return <>{children}</>;
}

function RootNavigation() {
  const mode = useThemeStore((state) => state.mode);
  const colors = useColors();
  const { reduceAnimations } = useLighterMode();
  const { t } = useI18n();
  useSyncSystemBackground(colors.background);
  const navigationTheme = useMemo(
    () => buildNavigationTheme(mode, colors),
    [mode, colors],
  );

  return (
    <ThemeProvider value={navigationTheme}>
      <ReducedMotionConfig mode={reduceAnimations ? ReduceMotion.Always : ReduceMotion.System} />
      <Stack
        screenOptions={{
          animation: reduceAnimations ? "none" : Platform.OS === "web" ? "fade" : "slide_from_right",
          fullScreenGestureEnabled: true,
          contentStyle: { backgroundColor: colors.background },
          // buildNavigationTheme maps card -> colors.surface; keep headers on the same token.
          headerStyle: { backgroundColor: colors.surface },
          headerTintColor: colors.text,
        }}
      >
        <Stack.Screen name="index" options={{ headerShown: false }} />
        <Stack.Screen name="(auth)" options={{ headerShown: false }} />
        <Stack.Screen name="lock" options={{ headerShown: false }} />
        <Stack.Screen name="setup-again" options={{ headerShown: false, gestureEnabled: false }} />
        <Stack.Screen name="(tabs)" options={{ headerShown: false }} />
        <Stack.Screen name="ChatRoom" options={{ title: t("nav.chat") }} />
        <Stack.Screen name="add-contact" options={{ title: t("nav.addContact") }} />
        <Stack.Screen name="contact-qr" options={{ title: t("nav.contactQr") }} />
        <Stack.Screen name="edit-profile" options={{ title: t("nav.editProfile") }} />
        <Stack.Screen name="CreateGroup" options={{ title: t("nav.createGroup") }} />
        <Stack.Screen name="GroupRoom" options={{ title: t("nav.group") }} />
        <Stack.Screen name="GroupInfo" options={{ title: t("nav.groupInfo") }} />
        <Stack.Screen name="group-membership-confirm" options={{ title: t("nav.confirmMembers") }} />
        <Stack.Screen
          name="safety-number"
          options={{ title: t("nav.safetyNumber") }}
        />
        <Stack.Screen name="profile-themes" options={{ title: t("nav.themes") }} />
        <Stack.Screen name="language" options={{ title: t("nav.language") }} />
        <Stack.Screen name="calendar-digits" options={{ title: t("nav.calendarDigits") }} />
        <Stack.Screen name="devices" options={{ title: t("nav.devices") }} />
        <Stack.Screen
          name="video-quality"
          options={{ title: t("nav.videoQuality") }}
        />
        <Stack.Screen
          name="auto-download"
          options={{ title: t("nav.autoDownload") }}
        />
        <Stack.Screen
          name="device-policy"
          options={{ title: t("nav.devicePolicy") }}
        />
        <Stack.Screen name="safety-checkup" options={{ title: t("nav.safetyCheckup") }} />
        <Stack.Screen name="privacy" options={{ title: t("nav.privacy") }} />
        <Stack.Screen name="duress-pin" options={{ title: t("nav.duressPin") }} />
        <Stack.Screen name="change-pin" options={{ title: t("nav.changePin") }} />
        <Stack.Screen name="enable-biometrics" options={{ headerShown: false, gestureEnabled: false }} />
        <Stack.Screen
          name="link-approve"
          options={{ title: t("nav.linkNewDevice") }}
        />
        <Stack.Screen
          name="history-transfer"
          options={{ title: t("nav.historyTransfer") }}
        />
        <Stack.Screen name="backup" options={{ title: t("nav.backup") }} />
        <Stack.Screen name="backup-create" options={{ title: t("nav.backupCreate") }} />
        <Stack.Screen name="backup-restore" options={{ title: t("nav.backupRestore") }} />
        <Stack.Screen name="servers" options={{ title: t("nav.servers") }} />
        <Stack.Screen name="server-add" options={{ title: t("nav.serverAdd") }} />
        <Stack.Screen name="server-detail" options={{ title: t("nav.server") }} />
        <Stack.Screen name="mesh-diagnostics" options={{ title: t("nav.meshDiagnostics") }} />
        <Stack.Screen name="message-requests" options={{ title: t("nav.messageRequests") }} />
        <Stack.Screen name="blocked-users" options={{ title: t("nav.blockedUsers") }} />
        <Stack.Screen name="about" options={{ title: t("nav.about") }} />
      </Stack>
      <StatusBar style={mode === "dark" ? "light" : "dark"} />
      {/* Decision 2026-12-06 (3): hardware-key failures are hard errors the user must see. */}
      <HardwareKeyWarning source={appHardwareKeys} />
      {/* Round 4: pin mismatch / changed server / unconfirmed fingerprint block the app. */}
      <ServerTrustGate />
      {/* FEAT-26 / FEAT-28: single safe navigation gate for notification taps & deep links. */}
      <SafeRouteBridge />
    </ThemeProvider>
  );
}

void SplashScreen.preventAutoHideAsync().catch(() => undefined);
installGlobalCrashHandler();

/** P2-15: once per launch, open the update gate early if the server needs a newer app (offline-safe). */
const startupMinVersionCheck = () =>
  checkServerMinVersionOnce({
    baseUrl: API_BASE_URL,
    clientVersion: CLIENT_VERSION,
    fetchFn: (url) => httpFetch(url, { method: "GET", headers: {}, timeoutMs: 10_000 }),
  });

export default function RootLayout() {
  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <KeyboardProvider>
        <ThemeInitializer>
          <AppErrorBoundary>
            {/* Step 11: update-required (server 426) and release-without-KT-key block the whole app. */}
            <AppGate ktPublicKeyBase64={KT_PUBLIC_KEY_BASE64} isDev={__DEV__} checkMinVersion={startupMinVersionCheck}>
            <AppServicesProvider>
              <AuthProvider>
                <AppLockProvider>
                  <SyncProvider>
                    <RootNavigation />
                  </SyncProvider>
                </AppLockProvider>
              </AuthProvider>
            </AppServicesProvider>
            </AppGate>
          </AppErrorBoundary>
        </ThemeInitializer>
      </KeyboardProvider>
    </GestureHandlerRootView>
  );
}
