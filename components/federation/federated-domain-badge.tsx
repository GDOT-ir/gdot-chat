import React from "react";
import { StyleSheet, View } from "react-native";

import { ThemedText } from "@/components/themed-text";
import { useColors } from "@/stores/theme-store";

import { t, ltrIsolate } from "@/lib/i18n";
export interface FederatedDomainBadgeProps {
  /** Remote peer or group home server domain (null/undefined for local home server). */
  serverDomain?: string | null;
  /** Compact fallback label when a local-home group contains members from other servers. */
  label?: string | null;
  /** True when the remote server has M = 0 KT witnesses configured. */
  unwitnessedWarning?: boolean;
  /** Optional prefix label (e.g. "Home server" for federated groups). */
  labelPrefix?: string;
  /** Optional accessibility label override. */
  accessibilityLabel?: string;
  /** Render a tighter pill for inline member rows (e.g. GroupInfo). */
  compact?: boolean;
  testID?: string;
}

/**
 * Displays a remote server domain pill (@server-b.example) or compact federated
 * indicator ("Federated") and optional unwitnessed KT warning (M = 0) in 1:1 chats,
 * group chats, Group Info, and contact lookup.
 */
export function FederatedDomainBadge({
  serverDomain,
  label,
  unwitnessedWarning = false,
  labelPrefix,
  accessibilityLabel,
  compact = false,
  testID = "federated-domain-badge",
}: FederatedDomainBadgeProps) {
  const colors = useColors();
  const domain = serverDomain?.trim().toLowerCase() || null;
  const fallbackLabel = label?.trim() || null;
  if (!domain && !fallbackLabel) return null;

  const displayText = domain
    ? (labelPrefix ? labelPrefix + ": @" + domain : "@" + domain)
    : fallbackLabel!;
  const a11yLabel =
    accessibilityLabel ??
    (domain
      ? (labelPrefix ? labelPrefix + " " + domain : t("federation.onAnotherServer", { domain: ltrIsolate(domain) }))
      : fallbackLabel!) +
      (unwitnessedWarning ? t("federation.badgeUnwitnessed") : "");

  return (
    <View
      style={[styles.row, compact ? styles.rowCompact : null]}
      testID={testID}
      accessibilityRole="text"
      accessibilityLabel={a11yLabel}
    >
      <View
        style={[
          styles.pill,
          compact ? styles.pillCompact : null,
          {
            backgroundColor: colors.backgroundSecondary,
            borderColor: colors.surfaceBorder,
          },
        ]}
      >
        <ThemedText
          style={[styles.pillText, compact ? styles.pillTextCompact : null, { color: colors.tint }]}
          lightColor={colors.tint}
          darkColor={colors.tint}
          numberOfLines={1}
        >
          {displayText}
        </ThemedText>
      </View>

      {unwitnessedWarning ? (
        <View
          testID="federated-unwitnessed-warning"
          style={[styles.warnPill, { borderColor: colors.warning, backgroundColor: colors.warningSurface }]}
        >
          <ThemedText
            style={styles.warnText}
            lightColor={colors.warning}
            darkColor={colors.warning}
            numberOfLines={1}
          >
            {t("federation.noWitnesses")}
          </ThemedText>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 4,
  },
  rowCompact: {
    paddingHorizontal: 0,
    paddingVertical: 0,
    gap: 4,
  },
  pill: {
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 2,
  },
  pillCompact: {
    paddingHorizontal: 6,
    paddingVertical: 1,
  },
  pillText: {
    fontSize: 12,
    fontWeight: "600",
  },
  pillTextCompact: {
    fontSize: 11,
  },
  warnPill: {
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 8,
    paddingVertical: 2,
  },
  warnText: {
    fontSize: 11,
    fontWeight: "600",
  },
});
