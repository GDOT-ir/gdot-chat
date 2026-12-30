import "@/lib/polyfills";
import { AppErrorBoundary } from "@/components/telemetry/app-error-boundary";
import { installGlobalCrashHandler } from "@/lib/telemetry/crash-reporter";
import { Stack, ThemeProvider } from "expo-router";
import { StatusBar } from "expo-status-bar";
import React, { useEffect, useMemo } from "react";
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
import { appHardwareKeys } from "@/lib/identity/app-hardware-keys";
import { AppLockProvider } from "@/lib/providers/app-lock-provider";
import { AuthProvider } from "@/lib/providers/auth-provider";
import { SyncProvider } from "@/lib/providers/sync-provider";
import { AppServicesProvider } from "@/lib/services/app-services-context";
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

  useEffect(() => {
    void initializeTheme();
  }, [initializeTheme]);

  useEffect(() => {
    const mode: "light" | "dark" = systemScheme === "dark" ? "dark" : "light";
    setSystemMode(mode);
  }, [systemScheme, setSystemMode]);

  return <>{children}</>;
}

function RootNavigation() {
  const mode = useThemeStore((state) => state.mode);
  const colors = useColors();
  const { reduceAnimations } = useLighterMode();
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
        <Stack.Screen name="ChatRoom" options={{ title: "Chat" }} />
        <Stack.Screen name="add-contact" options={{ title: "Add contact" }} />
        <Stack.Screen name="contact-qr" options={{ title: "Contact QR" }} />
        <Stack.Screen name="edit-profile" options={{ title: "Edit profile" }} />
        <Stack.Screen name="CreateGroup" options={{ title: "Create Group" }} />
        <Stack.Screen name="GroupRoom" options={{ title: "Group" }} />
        <Stack.Screen name="GroupInfo" options={{ title: "Group info" }} />
        <Stack.Screen name="group-membership-confirm" options={{ title: "Confirm members" }} />
        <Stack.Screen
          name="safety-number"
          options={{ title: "Safety number" }}
        />
        <Stack.Screen name="profile-themes" options={{ title: "Themes" }} />
        <Stack.Screen name="devices" options={{ title: "Your devices" }} />
        <Stack.Screen
          name="video-quality"
          options={{ title: "Voice and video messages" }}
        />
        <Stack.Screen
          name="auto-download"
          options={{ title: "Auto-download media" }}
        />
        <Stack.Screen
          name="device-policy"
          options={{ title: "Rules for adding and removing devices" }}
        />
        <Stack.Screen name="safety-checkup" options={{ title: "Safety checkup" }} />
        <Stack.Screen name="privacy" options={{ title: "Privacy and safety" }} />
        <Stack.Screen name="duress-pin" options={{ title: "Emergency erase PIN" }} />
        <Stack.Screen name="change-pin" options={{ title: "Change PIN or password" }} />
        <Stack.Screen name="enable-biometrics" options={{ headerShown: false, gestureEnabled: false }} />
        <Stack.Screen
          name="link-approve"
          options={{ title: "Link a new device" }}
        />
        <Stack.Screen
          name="history-transfer"
          options={{ title: "Copy chats" }}
        />
        <Stack.Screen name="backup" options={{ title: "Chat backup" }} />
        <Stack.Screen name="backup-create" options={{ title: "Create backup" }} />
        <Stack.Screen name="backup-restore" options={{ title: "Restore chats" }} />
        <Stack.Screen name="servers" options={{ title: "Servers" }} />
        <Stack.Screen name="server-add" options={{ title: "Add a server" }} />
        <Stack.Screen name="server-detail" options={{ title: "Server" }} />
        <Stack.Screen name="mesh-diagnostics" options={{ title: "Nearby messaging details" }} />
        <Stack.Screen name="message-requests" options={{ title: "Message requests" }} />
        <Stack.Screen name="blocked-users" options={{ title: "Blocked users" }} />
        <Stack.Screen name="about" options={{ title: "About & Legal" }} />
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
