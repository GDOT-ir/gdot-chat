import { Stack } from "expo-router";

import { useColors } from "@/stores/theme-store";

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
      <Stack.Screen name="login" options={{ title: "Sign in" }} />
      <Stack.Screen name="register" options={{ title: "Create account" }} />
      <Stack.Screen name="set-app-pin" options={{ title: "PIN or password" }} />
      <Stack.Screen name="link-device" options={{ title: "Link this phone" }} />
      {/* Registration (Phase 1 step 7): username → recovery code → finish (app lock + account). */}
      <Stack.Screen name="recovery-code" options={{ title: "Recovery code", headerBackVisible: false, gestureEnabled: false }} />
      <Stack.Screen name="finish-registration" options={{ title: "Create account", headerBackVisible: false, gestureEnabled: false }} />
      {/* Restore from a recovery code (also step 10 account recovery: ?mode=recover). */}
      <Stack.Screen name="enter-recovery-code" options={{ title: "Restore account" }} />
    </Stack>
  );
}
