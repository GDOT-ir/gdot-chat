/**
 * Round 6 Part 6b — Key Transparency Witness status & confirmation card.
 * Shows whether the active server's key-transparency log is confirmed by independent witnesses
 * (M-of-N quorum), running in explicit M = 0 intranet mode, or failing quorum (blocking new
 * trust decisions while existing chats continue with a warning).
 */
import MaterialIcons from "@expo/vector-icons/MaterialIcons";
import React, { useEffect, useState } from "react";
import { StyleSheet, View } from "react-native";

import { ThemedText } from "@/components/themed-text";
import { ScalePressable } from "@/components/ui/scale-pressable";
import { useColorScheme } from "@/hooks/use-color-scheme";
import type { KtWitnessStatus } from "@/lib/identity/kt-witness-verifier";
import type { KtWitnessConfig } from "@/lib/servers/profile-types";
import { useAppServices } from "@/lib/services/app-services-context";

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
      ? "#16A34A"
      : isWarning
        ? "#D97706"
        : "#64748B";

  let summary: string;
  if (status.state === "verified") {
    summary = `Verified by ${status.freshCount} of ${status.configuredCount} witnesses (quorum ${status.quorum})`;
  } else if (status.state === "no_witnesses") {
    summary = "Key log: no independent witnesses (M = 0 intranet mode)";
  } else if (status.state === "stale") {
    summary = "Key log not confirmed by witnesses (cosignatures are stale)";
  } else if (status.state === "quorum_failed") {
    summary = `Key log not confirmed by witnesses (${status.freshCount}/${status.quorum} valid)`;
  } else {
    summary = "Key transparency checks are disabled for this build";
  }

  return (
    <View
      testID="settings-kt-witness-card"
      style={[
        styles.card,
        {
          backgroundColor: isWarning
            ? isDark
              ? "#2E2110"
              : "#FFFBEB"
            : isDark
              ? "#122033"
              : "#F8FAFC",
          borderColor: isWarning
            ? "#D97706"
            : isDark
              ? "#23344E"
              : "#E2E8F0",
        },
      ]}
    >
      <View style={styles.header}>
        <MaterialIcons name={iconName} size={24} color={iconColor} />
        <View style={styles.copy}>
          <ThemedText type="defaultSemiBold">Key Transparency Witnesses</ThemedText>
          <ThemedText
            testID="settings-kt-witness-status"
            lightColor={isWarning ? "#92400E" : "#64748B"}
            darkColor={isWarning ? "#FDE68A" : "#AAB4C3"}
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
          lightColor="#92400E"
          darkColor="#FDE68A"
        >
          Existing chats keep working, but adding new contacts or verifying new devices is paused until witnesses confirm the key log.
        </ThemedText>
      ) : null}

      {pendingChange ? (
        <View
          testID="settings-kt-witness-change-box"
          style={[
            styles.changeBox,
            {
              backgroundColor: isDark ? "#1B2B44" : "#FFFFFF",
              borderColor: isDark ? "#2D3F5E" : "#CBD5E1",
            },
          ]}
        >
          <ThemedText type="defaultSemiBold" style={styles.changeTitle}>
            Server witness list changed
          </ThemedText>
          <ThemedText style={styles.changeDetail} lightColor="#475569" darkColor="#CBD5E1">
            The server advertised {pendingChange.witnesses.length} witness(es) with quorum M = {pendingChange.quorum}. Confirm only if your server admin announced this change.
          </ThemedText>
          <View style={styles.changeActions}>
            <ScalePressable
              testID="settings-kt-witness-confirm-change"
              accessibilityRole="button"
              disabled={busy}
              onPress={() => void handleConfirm()}
              style={[styles.btnPrimary, { opacity: busy ? 0.5 : 1 }]}
            >
              <ThemedText style={styles.btnPrimaryText}>Confirm change</ThemedText>
            </ScalePressable>
            {onDismissChange ? (
              <ScalePressable
                testID="settings-kt-witness-dismiss-change"
                accessibilityRole="button"
                disabled={busy}
                onPress={onDismissChange}
                style={[styles.btnSecondary, { borderColor: isDark ? "#2D3F5E" : "#CBD5E1" }]}
              >
                <ThemedText style={styles.btnSecondaryText}>Keep current</ThemedText>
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
              borderColor: isDark ? "#2D3F5E" : "#CBD5E1",
              opacity: busy ? 0.5 : 1,
            },
          ]}
        >
          <ThemedText type="defaultSemiBold" style={styles.refreshLabel}>
            {busy ? "Checking witnesses..." : "Check witness checkpoint"}
          </ThemedText>
        </ScalePressable>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  card: { borderRadius: 16, borderWidth: 1, padding: 14, gap: 10 },
  header: { flexDirection: "row", alignItems: "center", gap: 10 },
  copy: { flex: 1, gap: 2 },
  subtitle: { fontSize: 12, lineHeight: 16 },
  warningText: { fontSize: 12, lineHeight: 17 },
  changeBox: { borderRadius: 12, borderWidth: 1, padding: 10, gap: 6 },
  changeTitle: { fontSize: 13 },
  changeDetail: { fontSize: 12, lineHeight: 16 },
  changeActions: { flexDirection: "row", gap: 8, marginTop: 4 },
  btnPrimary: {
    flex: 1,
    borderRadius: 10,
    backgroundColor: "#2563EB",
    paddingVertical: 8,
    alignItems: "center",
  },
  btnPrimaryText: { color: "#FFFFFF", fontSize: 13, fontWeight: "600" },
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
