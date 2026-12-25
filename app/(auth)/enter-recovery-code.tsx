/**
 * Enter / restore a recovery code (Phase 1 steps 3 + 10): 24 words or Shamir shares, plus the
 * optional passphrase.
 *  - `?mode=recover` (login → "Recover with recovery code"): hands the code to the app-PIN step,
 *    which recovers the account on this phone (removes every old device, rotates the USK).
 *  - otherwise: stores the code for the screen in `?next=` (or the previous screen).
 */
import { type Href, useLocalSearchParams, useRouter } from "expo-router";
import React, { useEffect } from "react";
import { ScrollView, StyleSheet } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

import { RecoveryCodeEntry } from "@/components/identity/recovery-code-entry";
import { setPendingAppPinAuth } from "@/lib/auth/pending-app-pin-auth";
import { setScreenCaptureBlocked } from "@/lib/identity/app-hardware-keys";
import { defaultDeviceName } from "@/lib/identity/device-name";
import { setRestoredRecoveryCode } from "@/lib/identity/pending-recovery-code";

export default function EnterRecoveryCodeScreen() {
  const router = useRouter();
  const { next, mode } = useLocalSearchParams<{ next?: string; mode?: string }>();

  useEffect(() => {
    void setScreenCaptureBlocked(true);
    return () => void setScreenCaptureBlocked(false);
  }, []);

  return (
    <SafeAreaView style={styles.container}>
      <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        <RecoveryCodeEntry
          onRestore={(r) => {
            if (mode === "recover") {
              setPendingAppPinAuth({ kind: "recover", recoveryEntropy: r.entropy, passphrase: r.passphrase, deviceName: defaultDeviceName() });
              router.replace("/(auth)/set-app-pin" as Href);
              return;
            }
            setRestoredRecoveryCode(r);
            if (typeof next === "string" && next.startsWith("/") && !next.startsWith("//") && !next.includes("..")) router.replace(next as Href);
            else router.back();
          }}
        />
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({ container: { flex: 1 }, content: { padding: 24 } });
