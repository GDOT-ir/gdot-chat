import { Stack } from "expo-router";

import { useColors } from "@/stores/theme-store";

import { t } from "@/lib/i18n";
export default function AuthLayout() {
  const colors = useColors();
  return (
    <Stack
      screenOptions={{
        headerShown: true,
        // Nested stack screens paint their own background from the navigation theme. Setting the
        // app tokens here keeps sign-in screens on the active palette in dark mode too.
        contentStyle: { backgroundColor: colors.background },
        // buildNavigationTheme maps card -> colors.surface; keep headers on the same token.
        headerStyle: { backgroundColor: colors.surface },
        headerTintColor: colors.text,
      }}
    >
      <Stack.Screen name="login" options={{ title: t("nav.signIn") }} />
      <Stack.Screen name="register" options={{ title: t("welcome.createAccount") }} />
      <Stack.Screen name="set-app-pin" options={{ title: t("nav.pinOrPassword") }} />
      <Stack.Screen name="link-device" options={{ title: t("linkDevice.title") }} />
      {/* Registration (Phase 1 step 7): username → recovery code → finish (app lock + account). */}
      <Stack.Screen name="recovery-code" options={{ title: t("recovery.alertTitle"), headerBackVisible: false, gestureEnabled: false }} />
      <Stack.Screen name="finish-registration" options={{ title: t("welcome.createAccount"), headerBackVisible: false, gestureEnabled: false }} />
      {/* Restore from a recovery code (also step 10 account recovery: ?mode=recover). */}
      <Stack.Screen name="enter-recovery-code" options={{ title: t("nav.restoreAccount") }} />
    </Stack>
  );
}
