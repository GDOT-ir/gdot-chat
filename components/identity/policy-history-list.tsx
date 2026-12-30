/**
 * P2-14: Themed list of verified approval-rule changes derived from a signed `device_lists` chain.
 * Shared between own-account (`app/device-policy.tsx`) and contact (`app/safety-number.tsx`) views.
 */
import type { AppColorScheme } from "@/constants/theme";
import { useColors } from "@/stores/theme-store";
import React, { useMemo } from "react";
import { StyleSheet, View } from "react-native";

import { ThemedText } from "@/components/themed-text";
import { formatPolicyTimestamp, type PolicyHistoryEntry } from "@/lib/identity/policy-history";

import { t } from "@/lib/i18n";
export type PolicyHistoryListProps = {
  entries: readonly PolicyHistoryEntry[];
  title?: string;
  emptyText?: string;
  testIDPrefix?: string;
  compact?: boolean;
};

export function PolicyHistoryList({
  entries,
  title = t("policyHistory.title"),
  emptyText = t("policyHistory.empty"),
  testIDPrefix = "policy-history",
  compact = false,
}: PolicyHistoryListProps) {
  const colors = useColors();
  const styles = useMemo(() => createStyles(colors, compact), [colors, compact]);

  return (
    <View style={styles.section} testID={testIDPrefix + "-section"}>
      <ThemedText type="defaultSemiBold">{title}</ThemedText>
      {entries.length === 0 ? (
        <ThemedText style={styles.empty} testID={testIDPrefix + "-empty"}>
          {emptyText}
        </ThemedText>
      ) : (
        <View style={styles.list}>
          {entries.map((entry) => {
            const isLooser = entry.direction === "looser";
            const timestamp = formatPolicyTimestamp(entry.issuedAt);
            const signerText =
              entry.signerKind === "MIK"
                ? t("policyHistory.approvedWith", { signer: entry.signerLabel })
                : t("policyHistory.approvedBy", { signer: entry.signerLabel });
            return (
              <View
                key={entry.version}
                style={styles.card}
                testID={testIDPrefix + "-item-" + entry.version}
              >
                <View style={styles.headerRow}>
                  <View style={[styles.badge, isLooser ? styles.badgeLooser : styles.badgeStricter]}>
                    <ThemedText
                      style={[
                        styles.badgeText,
                        isLooser ? styles.badgeTextLooser : styles.badgeTextStricter,
                      ]}
                    >
                      {isLooser ? t("policyHistory.looser") : t("policyHistory.stricter")}
                    </ThemedText>
                  </View>
                  <ThemedText style={styles.meta}>
                    {timestamp ? "v" + entry.version + " · " + timestamp : "v" + entry.version}
                  </ThemedText>
                </View>

                <View style={styles.changes}>
                  {entry.changes.map((line) => (
                    <ThemedText key={line} style={styles.changeLine}>
                      {"• " + line}
                    </ThemedText>
                  ))}
                </View>

                <ThemedText style={styles.signer}>{signerText}</ThemedText>
              </View>
            );
          })}
        </View>
      )}
    </View>
  );
}

const createStyles = (colors: AppColorScheme, compact: boolean) =>
  StyleSheet.create({
    section: {
      gap: compact ? 8 : 10,
      marginTop: compact ? 4 : 12,
    },
    empty: {
      color: colors.textMuted,
      lineHeight: 20,
    },
    list: {
      gap: compact ? 8 : 10,
    },
    card: {
      padding: compact ? 10 : 12,
      borderRadius: 12,
      backgroundColor: colors.surface,
      borderWidth: 1,
      borderColor: colors.surfaceBorder,
      gap: 6,
    },
    headerRow: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      gap: 8,
      flexWrap: "wrap",
    },
    badge: {
      paddingHorizontal: 8,
      paddingVertical: 2,
      borderRadius: 999,
      borderWidth: 1,
    },
    badgeLooser: {
      backgroundColor: colors.warningSurface,
      borderColor: colors.warningBorder,
    },
    badgeStricter: {
      backgroundColor: colors.infoSurface,
      borderColor: colors.infoBorder,
    },
    badgeText: {
      fontSize: 12,
      fontWeight: "600",
    },
    badgeTextLooser: {
      color: colors.warning,
    },
    badgeTextStricter: {
      color: colors.tint,
    },
    meta: {
      fontSize: 12,
      color: colors.textMuted,
    },
    changes: {
      gap: 2,
    },
    changeLine: {
      fontSize: 14,
      lineHeight: 20,
    },
    signer: {
      fontSize: 12,
      color: colors.textMuted,
    },
  });
