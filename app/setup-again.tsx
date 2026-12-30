/**
 * GC-17: this phone is registered but its identity private key is missing or unreadable, so it
 * cannot send, read or receive anything. The key cannot be recovered; the only fix is the
 * destructive sign-out (same flow and confirmation as Settings → Log out) and setting the phone up
 * again with the recovery code or by linking it from another device.
 */
import type { AppColorScheme } from "@/constants/theme";
import { useColors } from "@/stores/theme-store";
import React, { useState , useMemo } from "react";
import { ActivityIndicator, Alert, StyleSheet } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

import { SignOutConfirmModal } from "@/components/sign-out-confirm-modal";
import { ThemedText } from "@/components/themed-text";
import { ScalePressable } from "@/components/ui/scale-pressable";
import { useAuth } from "@/lib/providers/auth-provider";

export const SET_UP_AGAIN_TITLE = "Set up this phone again";
export const SET_UP_AGAIN_BODY =
  "This phone's encryption key is missing, so it cannot send or read messages. " +
  "Erase Gdot Chat on this phone, then sign in again with your recovery code or link it from another device.";

export default function SetUpAgainScreen() {
  const colors = useColors();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const { signOut } = useAuth();
  const [confirmVisible, setConfirmVisible] = useState(false);
  const [busy, setBusy] = useState(false);

  const onConfirm = () => {
    setBusy(true);
    // AuthProvider sends the signed-out phone to the login screen.
    void signOut()
      .then((result) => {
        if (result.failures.length > 0) {
          Alert.alert(
            "Logged out",
            "You are logged out, but some local data could not be removed: " +
              result.failures.map((f) => f.step).join(", ") +
              ". It is encrypted and its key was deleted.",
          );
        }
      })
      .catch(() => {
        Alert.alert("Log out", "Could not sign out. Try again.");
      })
      .finally(() => {
        setBusy(false);
        setConfirmVisible(false);
      });
  };

  return (
    <SafeAreaView style={styles.container} testID="setup-again-screen">
      <ThemedText type="title" style={styles.center}>
        {SET_UP_AGAIN_TITLE}
      </ThemedText>
      <ThemedText style={[styles.center, styles.sub]}>{SET_UP_AGAIN_BODY}</ThemedText>
      <ScalePressable
        style={styles.button}
        contentStyle={{ alignItems: "center" }}
        disabled={busy}
        accessibilityLabel="Erase and set up again"
        onPress={() => setConfirmVisible(true)}
      >
        {busy ? <ActivityIndicator color={colors.onError} /> : <ThemedText style={styles.buttonText}>Erase and set up again</ThemedText>}
      </ScalePressable>
      <SignOutConfirmModal
        visible={confirmVisible}
        busy={busy}
        onCancel={() => setConfirmVisible(false)}
        onConfirm={onConfirm}
      />
    </SafeAreaView>
  );
}

const createStyles = (colors: AppColorScheme) => StyleSheet.create({
  container: { flex: 1, justifyContent: "center", alignItems: "center", padding: 24, gap: 16 },
  center: { textAlign: "center" },
  sub: { opacity: 0.7 },
  button: {
    backgroundColor: colors.error,
    paddingHorizontal: 32,
    paddingVertical: 14,
    borderRadius: 10,
    minWidth: 160,
    alignItems: "center",
  },
  buttonText: { color: colors.onError, fontWeight: "600" },
});
