/**
 * App-wide warning for hardware-key failures (decision 2026-12-06 (3)): a failing Secure Enclave /
 * StrongBox / TEE key is a hard error with no silent software fallback, so the user must be told
 * clearly what happened and what to do. Mounted once in app/_layout.tsx; listens to the
 * HardwareKeys facade (and shows failures that happened before it mounted).
 *
 * Round 3: two more, separate warnings — (6) the hardware key was reset because the screen lock
 * changed ("KEY_INVALIDATED"), and (3) keys found in software storage on a phone that has secure
 * hardware ("SOFTWARE_FALLBACK"): both mean this phone must be set up again.
 */
import type { AppColorScheme } from "@/constants/theme";
import React, { useEffect, useState , useMemo } from "react";
import { Pressable, StyleSheet, View } from "react-native";

import { ThemedText } from "@/components/themed-text";
import type { HardwareFailure, HardwareKeys } from "@/lib/identity/hardware-keys";
import { useColors } from "@/stores/theme-store";

import { t } from "@/lib/i18n";
export type HardwareFailureSource = Pick<HardwareKeys, "onHardwareFailure" | "recentFailures">;

export type HardwareWarningKind = "key-invalidated" | "software-fallback" | "storage" | "hardware";

export function hardwareFailureMessage(f: HardwareFailure): { title: string; body: string; kind: HardwareWarningKind } {
  if (f.code === "KEY_INVALIDATED") {
    return {
      kind: "key-invalidated",
      title: t("hardware.screenLockTitle"),
      body: t("hardware.screenLockBody"),
    };
  }
  if (f.code === "SOFTWARE_FALLBACK") {
    return {
      kind: "software-fallback",
      title: t("hardware.softwareTitle"),
      body: t("hardware.softwareBody"),
    };
  }
  if (f.backend === "software") {
    return {
      kind: "storage",
      title: t("hardware.storageTitle"),
      body: t("hardware.storageBody"),
    };
  }
  const what =
    f.operation === "unwrap"
      ? t("hardware.failedUnlock")
      : f.operation === "sign"
        ? t("hardware.failedSign")
        : f.operation === "wrap"
          ? t("hardware.failedProtect")
          : t("hardware.failedCreate");
  return {
    kind: "hardware",
    title: t("hardware.failedTitle"),
    body: t("hardware.failedBody", { what: what }),
  };
}

export function HardwareKeyWarning({ source }: { source: HardwareFailureSource }) {
  const colors = useColors();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const [failure, setFailure] = useState<HardwareFailure | null>(() => {
    const recent = source.recentFailures();
    return recent.length ? recent[recent.length - 1]! : null;
  });
  const [dismissedAt, setDismissedAt] = useState<number | null>(null);

  useEffect(() => source.onHardwareFailure((f) => setFailure(f)), [source]);

  if (!failure || (dismissedAt !== null && failure.at <= dismissedAt)) return null;
  const { title, body, kind } = hardwareFailureMessage(failure);
  return (
    <View
      testID="hardware-key-warning"
      accessibilityRole="alert"
      style={[styles.banner, { backgroundColor: colors.error }]}
      pointerEvents="box-none"
    >
      <View style={styles.text} testID={`hardware-key-warning-${kind}`}>
        <ThemedText style={styles.title}>{title}</ThemedText>
        <ThemedText style={styles.body}>{body}</ThemedText>
      </View>
      <Pressable
        testID="hardware-key-warning-dismiss"
        accessibilityRole="button"
        accessibilityLabel={t("hardware.dismissA11y")}
        onPress={() => setDismissedAt(failure.at)}
        hitSlop={12}
      >
        <ThemedText style={styles.dismiss}>{t("common.dismiss")}</ThemedText>
      </Pressable>
    </View>
  );
}

const createStyles = (colors: AppColorScheme) => StyleSheet.create({
  banner: {
    position: "absolute",
    top: 48,
    left: 12,
    right: 12,
    zIndex: 1000,
    borderRadius: 14,
    padding: 14,
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 12,
  },
  text: { flex: 1, gap: 4 },
  title: { color: colors.onError, fontWeight: "700", fontSize: 16 },
  body: { color: colors.onError, fontSize: 13, lineHeight: 18 },
  dismiss: { color: colors.onError, fontWeight: "700", fontSize: 14 },
});
