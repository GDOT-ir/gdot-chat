import React, { useEffect, useState } from "react";
import { StyleSheet, View } from "react-native";

import { ThemedText } from "@/components/themed-text";
import type { FederationStatusResponse } from "@/lib/federation/federation-client";
import type { FederatedServerTrustRecord } from "@/lib/federation/federation-types";
import { useAppServices } from "@/lib/services/app-services-context";
import { useColors } from "@/stores/theme-store";

export interface FederationStatusCardProps {
  /** Optional overrides for deterministic testing or preloaded views. */
  statusOverride?: FederationStatusResponse | null;
  pinnedOverride?: FederatedServerTrustRecord[] | null;
}

/**
 * Round 9: Displays active server federation status (OFF by default), own server domain,
 * allow-listed peer servers, and locally pinned remote server trust records.
 */
export function FederationStatusCard({
  statusOverride,
  pinnedOverride,
}: FederationStatusCardProps = {}) {
  const colors = useColors();
  const services = useAppServices();
  const [fetchedStatus, setStatus] = useState<FederationStatusResponse | null>(null);
  const [fetchedPinned, setPinned] = useState<FederatedServerTrustRecord[]>([]);
  const [fetchedLoaded, setLoaded] = useState(false);

  const status = statusOverride !== undefined ? statusOverride : fetchedStatus;
  const pinned = pinnedOverride !== undefined ? (pinnedOverride ?? []) : fetchedPinned;
  const loaded = (statusOverride !== undefined && pinnedOverride !== undefined) || fetchedLoaded;

  useEffect(() => {
    if (statusOverride !== undefined && pinnedOverride !== undefined) {
      return;
    }

    let alive = true;
    const load = async () => {
      try {
        const [st, pins] = await Promise.all([
          statusOverride !== undefined
            ? Promise.resolve(statusOverride)
            : (services.federationClient ? services.federationClient.getFederationStatus().catch(() => null) : Promise.resolve(null)),
          pinnedOverride !== undefined
            ? Promise.resolve(pinnedOverride ?? [])
            : (services.federatedTrustStore ? services.federatedTrustStore.list().catch(() => []) : Promise.resolve([])),
        ]);
        if (!alive) return;
        setStatus(st);
        setPinned(pins);
      } finally {
        if (alive) setLoaded(true);
      }
    };
    void load();
    return () => {
      alive = false;
    };
  }, [services.federationClient, services.federatedTrustStore, statusOverride, pinnedOverride]);

  const enabled = Boolean(status?.enabled);

  return (
    <View
      testID="federation-status-card"
      style={[
        styles.card,
        {
          backgroundColor: colors.surfaceElevated,
          borderColor: colors.surfaceBorder,
        },
      ]}
    >
      <View style={styles.header}>
        <ThemedText type="defaultSemiBold" testID="federation-status-title" style={[styles.title, { color: colors.text }]}>
          Chatting with people on other servers
        </ThemedText>
        <View
          testID="federation-enabled-badge"
          style={[
            styles.badge,
            {
              backgroundColor: enabled ? colors.successSurface : colors.backgroundSecondary,
              borderColor: enabled ? colors.success : colors.surfaceBorder,
            },
          ]}
        >
          <ThemedText
            style={styles.badgeText}
            lightColor={enabled ? colors.success : colors.textMuted}
            darkColor={enabled ? colors.success : colors.textMuted}
          >
            {!loaded ? "Checking..." : enabled ? "Enabled" : "Disabled"}
          </ThemedText>
        </View>
      </View>

      <ThemedText
        style={[styles.desc, { color: colors.textMuted }]}
        lightColor={colors.textMuted}
        darkColor={colors.textMuted}
      >
        {enabled
          ? "You can chat with people on the approved other servers of @" + (status?.serverDomain || "your server") + ". Your phone only connects to your own server."
          : "Chatting with other servers is off on your server. You can only reach people on your own server unless its admin allows other servers."}
      </ThemedText>

      {enabled && status?.peers && status.peers.length > 0 ? (
        <View style={styles.section} testID="federation-allowlist-section">
          <ThemedText style={[styles.sectionTitle, { color: colors.text }]}>
            Approved other servers ({status.peers.length})
          </ThemedText>
          {status.peers.map((peer) => (
            <ThemedText
              key={peer}
              style={[styles.itemText, { color: colors.textMuted }]}
              lightColor={colors.textMuted}
              darkColor={colors.textMuted}
            >
              {"• @" + peer}
            </ThemedText>
          ))}
        </View>
      ) : null}

      {pinned.length > 0 ? (
        <View style={styles.section} testID="federation-pinned-section">
          <ThemedText style={[styles.sectionTitle, { color: colors.text }]}>
            Trusted other servers ({pinned.length})
          </ThemedText>
          {pinned.map((rec) => (
            <ThemedText
              key={rec.serverDomain}
              style={[styles.itemText, { color: colors.textMuted }]}
              lightColor={colors.textMuted}
              darkColor={colors.textMuted}
            >
              {"• @" + rec.serverDomain + " (" + rec.ktWitnessQuorum + " independent checkers needed)"}
            </ThemedText>
          ))}
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    borderWidth: 1,
    borderRadius: 18,
    padding: 14,
    gap: 8,
  },
  header: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    maxWidth: "100%",
    minWidth: 0,
  },
  title: {
    flexShrink: 1,
    minWidth: 0,
  },
  badge: {
    flexShrink: 1,
    minWidth: 0,
    maxWidth: "100%",
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 2,
  },
  badgeText: {
    flexShrink: 1,
    fontSize: 12,
    fontWeight: "600",
  },
  desc: {
    fontSize: 13,
    lineHeight: 18,
  },
  section: {
    marginTop: 4,
    gap: 2,
  },
  sectionTitle: {
    fontSize: 12,
    fontWeight: "600",
  },
  itemText: {
    fontSize: 12,
  },
});
