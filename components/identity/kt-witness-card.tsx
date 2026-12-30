/**
 * Round 6 Part 6b — Key Transparency Witness status & confirmation card.
 * Shows whether the active server's key-transparency log is confirmed by independent witnesses
 * (M-of-N quorum), running in explicit M = 0 intranet mode, or failing quorum (blocking new
 * trust decisions while existing chats continue with a warning).
 */
import type { AppColorScheme } from "@/constants/theme";
import { useColors } from "@/stores/theme-store";
import MaterialIcons from "@expo/vector-icons/MaterialIcons";
import React, { useEffect, useState , useMemo } from "react";
import { StyleSheet, View } from "react-native";

import { ThemedText } from "@/components/themed-text";
import { ScalePressable } from "@/components/ui/scale-pressable";
import { useColorScheme } from "@/hooks/use-color-scheme";
import type { KtWitnessStatus } from "@/lib/identity/kt-witness-verifier";
import type { KtWitnessConfig } from "@/lib/servers/profile-types";
import { useAppServices } from "@/lib/services/app-services-context";

import { t } from "@/lib/i18n";
export type PendingWitnessChange = {
  witnesses: KtWitnessConfig[];
  quorum: number;
};

export type KtWitnessCardProps = {
  /** Optional override for Server Detail or tests. */
  pendingChange?: PendingWitnessChange | null;
  onConfirmChange?: (change: PendingWitnessChange) => Promise<void> | void;
  onDismissChange?: () => void;
};

export function KtWitnessCard({
  pendingChange = null,
  onConfirmChange,
  onDismissChange,
}: KtWitnessCardProps) {
  const colors = useColors();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const { ktVerifier } = useAppServices();
  const isDark = (useColorScheme() ?? "light") === "dark";
  const [status, setStatus] = useState<KtWitnessStatus>(() =>
    ktVerifier
      ? ktVerifier.witnessStatus()
      : {
          state: "disabled",
          validCount: 0,
          freshCount: 0,
          quorum: 0,
          configuredCount: 0,
          newestCosignedAt: null,
        },
  );
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!ktVerifier) return;
    return ktVerifier.onWitnessStatus(setStatus);
  }, [ktVerifier]);

  const handleRefresh = async () => {
    if (!ktVerifier || busy) return;
    setBusy(true);
    try {
      await ktVerifier.refreshHead();
      setStatus(ktVerifier.witnessStatus());
    } finally {
      setBusy(false);
    }
  };

  const handleConfirm = async () => {
    if (!pendingChange || !onConfirmChange || busy) return;
    setBusy(true);
    try {
      await onConfirmChange(pendingChange);
    } finally {
      setBusy(false);
    }
  };

  const isWarning = status.state === "quorum_failed" || status.state === "stale";
  const iconName =
    status.state === "verified"
      ? "verified"
      : isWarning
        ? "warning"
        : "shield";
  const iconColor =
    status.state === "verified"
      ? colors.success
      : isWarning
        ? colors.warning
        : colors.textMuted;

  let summary: string;
  if (status.state === "verified") {
    summary = t("checkers.verified", { fresh: status.freshCount, configured: status.configuredCount, quorum: status.quorum });
  } else if (status.state === "no_witnesses") {
    summary = t("checkers.noWitnesses");
  } else if (status.state === "stale") {
    summary = t("checkers.stale");
  } else if (status.state === "quorum_failed") {
    summary = t("checkers.quorumFailed", { fresh: status.freshCount, quorum: status.quorum });
  } else {
    summary = t("checkers.disabledBuild");
  }

  return (
    <View
      testID="settings-kt-witness-card"
      style={[
        styles.card,
        {
          backgroundColor: isWarning
            ? colors.warningSurface : colors.surfaceElevated,
          borderColor: isWarning
            ? colors.warning
            : isDark
              ? colors.surfaceBorder
              : colors.surfaceBorder,
        },
      ]}
    >
      <View style={styles.header}>
        <MaterialIcons name={iconName} size={24} color={iconColor} />
        <View style={styles.copy}>
          <ThemedText type="defaultSemiBold">{t("checkers.title")}</ThemedText>
          <ThemedText
            testID="settings-kt-witness-status"
            lightColor={isWarning ? colors.warning : colors.textMuted}
            darkColor={isWarning ? colors.warning : colors.textMuted}
            style={styles.subtitle}
          >
            {summary}
          </ThemedText>
        </View>
      </View>

      {isWarning ? (
        <ThemedText
          testID="settings-kt-witness-warning"
          style={styles.warningText}
          lightColor={colors.warning}
          darkColor={colors.warning}
        >
          {t("checkers.paused")}
        </ThemedText>
      ) : null}

      {pendingChange ? (
        <View
          testID="settings-kt-witness-change-box"
          style={[
            styles.changeBox,
            {
              backgroundColor: colors.surfaceElevated,
              borderColor: colors.surfaceBorder,
            },
          ]}
        >
          <ThemedText type="defaultSemiBold" style={styles.changeTitle}>
            {t("checkers.listChanged")}
          </ThemedText>
          <ThemedText style={styles.changeDetail} lightColor={colors.textSecondary} darkColor={colors.textSecondary}>{t("checkers.advertised", { count: pendingChange.witnesses.length, quorum: pendingChange.quorum })}</ThemedText>
          <View style={styles.changeActions}>
            <ScalePressable
              testID="settings-kt-witness-confirm-change"
              accessibilityRole="button"
              disabled={busy}
              onPress={() => void handleConfirm()}
              style={[styles.btnPrimary, { opacity: busy ? 0.5 : 1 }]}
              contentStyle={{ alignItems: "center" }}
            >
              <ThemedText style={styles.btnPrimaryText}>{t("checkers.confirmChange")}</ThemedText>
            </ScalePressable>
            {onDismissChange ? (
              <ScalePressable
                testID="settings-kt-witness-dismiss-change"
                accessibilityRole="button"
                disabled={busy}
                onPress={onDismissChange}
                style={[styles.btnSecondary, { borderColor: colors.surfaceBorder }]}
                contentStyle={{ alignItems: "center" }}
              >
                <ThemedText style={styles.btnSecondaryText}>{t("checkers.keepCurrent")}</ThemedText>
              </ScalePressable>
            ) : null}
          </View>
        </View>
      ) : null}

      {ktVerifier && ktVerifier.enabled ? (
        <ScalePressable
          testID="settings-kt-witness-refresh"
          accessibilityRole="button"
          disabled={busy}
          onPress={() => void handleRefresh()}
          style={[
            styles.refreshBtn,
            {
              borderColor: colors.surfaceBorder,
              opacity: busy ? 0.5 : 1,
            },
          ]}
          contentStyle={{ alignItems: "center" }}
        >
          <ThemedText type="defaultSemiBold" style={styles.refreshLabel}>
            {busy ? t("checkers.checking") : t("checkers.check")}
          </ThemedText>
        </ScalePressable>
      ) : null}
    </View>
  );
}

const createStyles = (colors: AppColorScheme) => StyleSheet.create({
  card: { borderRadius: 18, borderWidth: 1, padding: 14, gap: 10 },
  header: { flexDirection: "row", alignItems: "center", gap: 10 },
  copy: { flex: 1, minWidth: 0, gap: 2 },
  subtitle: { fontSize: 12, lineHeight: 16 },
  warningText: { fontSize: 12, lineHeight: 17 },
  changeBox: { borderRadius: 12, borderWidth: 1, padding: 10, gap: 6 },
  changeTitle: { fontSize: 13 },
  changeDetail: { fontSize: 12, lineHeight: 16 },
  changeActions: { flexDirection: "row", gap: 8, marginTop: 4 },
  btnPrimary: {
    flex: 1,
    borderRadius: 10,
    backgroundColor: colors.tint,
    paddingVertical: 8,
    alignItems: "center",
  },
  btnPrimaryText: { color: colors.onTint, fontSize: 13, fontWeight: "600" },
  btnSecondary: {
    flex: 1,
    borderRadius: 10,
    borderWidth: 1,
    paddingVertical: 8,
    alignItems: "center",
  },
  btnSecondaryText: { fontSize: 13, fontWeight: "600" },
  refreshBtn: { borderRadius: 10, borderWidth: 1, paddingVertical: 8, alignItems: "center" },
  refreshLabel: { fontSize: 13 },
});
