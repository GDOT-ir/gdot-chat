/** Recovery-code setup (Phase 1 step 3; part of registration since step 7). */
import { type Href, useRouter } from "expo-router";
import React, { useEffect, useMemo } from "react";
import { ScrollView, StyleSheet } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

import { RecoveryCodeSetup } from "@/components/identity/recovery-code-setup";
import { setScreenCaptureBlocked } from "@/lib/identity/app-hardware-keys";
import { clearPendingRecoverySetup, peekPendingRecoverySetup } from "@/lib/identity/pending-recovery-code";
import { entropyToWords } from "@/lib/identity/recovery-code";

export default function RecoveryCodeScreen() {
  const router = useRouter();
  const pending = peekPendingRecoverySetup();
  const words = useMemo(() => (pending ? entropyToWords(pending.entropy) : null), [pending]);

  useEffect(() => {
    if (!pending) router.replace("/(auth)/login" as Href);
  }, [pending, router]);

  if (!pending || !words) return null;
  return (
    <SafeAreaView style={styles.container}>
      <ScrollView contentContainerStyle={styles.content}>
        <RecoveryCodeSetup
          words={words}
          shareTexts={pending.shareTexts}
          setScreenCaptureBlocked={setScreenCaptureBlocked}
          onConfirmed={() => {
            const next = pending.next;
            clearPendingRecoverySetup();
            router.replace(next as Href);
          }}
        />
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({ container: { flex: 1 }, content: { padding: 24 } });
