import React from "react";
import { StyleSheet, View } from "react-native";

import { ThemedText } from "@/components/themed-text";
import { useColors } from "@/stores/theme-store";

export interface FederatedDomainBadgeProps {
  /** Remote peer or group home server domain (null/undefined for local home server). */
  serverDomain?: string | null;
  /** True when the remote server has M = 0 KT witnesses configured. */
  unwitnessedWarning?: boolean;
  /** Optional prefix label (e.g. "Home server" for federated groups). */
  labelPrefix?: string;
  testID?: string;
}

/**
 * Round 9: Displays a remote server domain pill (@server-b.example) and optional
 * unwitnessed KT warning (M = 0) in 1:1 chats, group chats, and contact lookup.
 * Coexists cleanly alongside Round 8's "Mesh" delivery badge.
 */
export function FederatedDomainBadge({
  serverDomain,
  unwitnessedWarning = false,
  labelPrefix,
  testID = "federated-domain-badge",
}: FederatedDomainBadgeProps) {
  const colors = useColors();
  const domain = serverDomain?.trim().toLowerCase();
  if (!domain) return null;

  return (
    <View style={styles.row} testID={testID}>
      <View
        style={[
          styles.pill,
          {
            backgroundColor: colors.backgroundSecondary,
            borderColor: colors.surfaceBorder,
          },
        ]}
      >
        <ThemedText
          style={[styles.pillText, { color: colors.tint }]}
          lightColor={colors.tint}
          darkColor={colors.tint}
          numberOfLines={1}
        >
          {labelPrefix ? labelPrefix + ": @" + domain : "@" + domain}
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
            No KT witnesses (M=0)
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
  pill: {
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 2,
  },
  pillText: {
    fontSize: 12,
    fontWeight: "600",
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
