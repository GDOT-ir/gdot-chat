import type { AppColorScheme } from "@/constants/theme";
import { useColors } from "@/stores/theme-store";
import React, { useSyncExternalStore , useMemo } from "react";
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
  const colors = useColors();
  const styles = useMemo(() => createStyles(colors), [colors]);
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

const createStyles = (colors: AppColorScheme) => StyleSheet.create({
  banner: {
    backgroundColor: colors.infoSurface,
    borderColor: colors.tint,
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
    backgroundColor: colors.infoSurface,
  },
  dismissText: { fontSize: 13, fontWeight: "600" },
});
