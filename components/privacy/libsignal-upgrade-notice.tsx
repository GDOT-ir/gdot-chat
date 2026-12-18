import React, { useSyncExternalStore } from "react";
import { StyleSheet, View } from "react-native";

import { ThemedText } from "@/components/themed-text";
import { ScalePressable } from "@/components/ui/scale-pressable";
import type { LibSignalCutoverService } from "@/lib/session/libsignal-cutover";
import { useAppServices } from "@/lib/services/app-services-context";

export function LibSignalUpgradeNoticeCard({
  cutover,
}: {
  cutover: Pick<LibSignalCutoverService, "subscribe" | "getSnapshot" | "dismissNotice">;
}) {
  const state = useSyncExternalStore(cutover.subscribe, cutover.getSnapshot, cutover.getSnapshot);
  if (!state.showNotice) return null;
  return (
    <View testID="libsignal-upgrade-notice" style={styles.banner}>
      <ThemedText style={styles.title}>Encryption upgraded to post-quantum libsignal</ThemedText>
      <ThemedText style={styles.body}>
        Active chat and group sessions were refreshed automatically for v0.4.0. Your safety numbers did not change.
      </ThemedText>
      <ScalePressable
        testID="libsignal-upgrade-notice-dismiss"
        accessibilityRole="button"
        style={styles.dismissBtn}
        onPress={() => void cutover.dismissNotice()}
      >
        <ThemedText style={styles.dismissText}>Dismiss</ThemedText>
      </ScalePressable>
    </View>
  );
}

export function LibSignalUpgradeNotice() {
  const { libSignalCutover } = useAppServices();
  if (!libSignalCutover) return null;
  return <LibSignalUpgradeNoticeCard cutover={libSignalCutover} />;
}

const styles = StyleSheet.create({
  banner: {
    backgroundColor: "rgba(37,99,235,0.12)",
    borderColor: "#3B82F6",
    borderWidth: 1,
    borderRadius: 12,
    padding: 12,
    marginVertical: 6,
    gap: 6,
  },
  title: { fontSize: 14, fontWeight: "700" },
  body: { fontSize: 13, lineHeight: 18 },
  dismissBtn: {
    alignSelf: "flex-end",
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 8,
    backgroundColor: "rgba(59,130,246,0.18)",
  },
  dismissText: { fontSize: 13, fontWeight: "600" },
});
