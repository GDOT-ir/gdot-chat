import { Stack } from "expo-router";

export default function AuthLayout() {
  return (
    <Stack screenOptions={{ headerShown: true }}>
      <Stack.Screen name="login" options={{ title: "Sign in" }} />
      <Stack.Screen name="register" options={{ title: "Create account" }} />
      <Stack.Screen name="set-app-pin" options={{ title: "App PIN" }} />
      <Stack.Screen name="link-device" options={{ title: "Link this phone" }} />
      {/* Registration (Phase 1 step 7): username → recovery code → finish (app lock + account). */}
      <Stack.Screen name="recovery-code" options={{ title: "Recovery code", headerBackVisible: false, gestureEnabled: false }} />
      <Stack.Screen name="finish-registration" options={{ title: "Create account", headerBackVisible: false, gestureEnabled: false }} />
      {/* Restore from a recovery code (also step 10 account recovery: ?mode=recover). */}
      <Stack.Screen name="enter-recovery-code" options={{ title: "Restore account" }} />
    </Stack>
  );
}
