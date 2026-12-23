/**
 * Round 8 — Mesh Diagnostics screen for inspecting native transport capabilities,
 * discovered peers (including Hotspot host & Classic BT pairing status),
 * relay queue stats, and running two-phone ping/range benchmarks.
 */
import type { AppColorScheme } from "@/constants/theme";
import { useColors } from "@/stores/theme-store";
import MaterialIcons from "@expo/vector-icons/MaterialIcons";
import React, { useCallback, useEffect, useState , useMemo } from "react";
import { ScrollView, StyleSheet, View } from "react-native";

import { ThemedText } from "@/components/themed-text";
import { ThemedView } from "@/components/themed-view";
import { ScalePressable } from "@/components/ui/scale-pressable";
import { useColorScheme } from "@/hooks/use-color-scheme";
import type { MeshRelayStats } from "@/lib/db/mesh-relay-store";
import type {
  MeshDiagnosticsPingResult,
  MeshServiceSnapshot,
} from "@/lib/mesh/mesh-relay-service";
import type { MeshCapabilities, MeshTransportKind } from "@/lib/mesh/mesh-types";
import { useAppServices } from "@/lib/services/app-services-context";

const TRANSPORT_LABELS: Record<MeshTransportKind, string> = {
  lan: "Local Wi-Fi / Hotspot LAN",
  wifi_direct: "Wi-Fi Direct",
  multipeer: "Multipeer (iOS P2P Wi-Fi/BLE)",
  classic_bt: "Classic Bluetooth (RFCOMM)",
  ble: "Bluetooth Low Energy (BLE)",
};

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

export default function MeshDiagnosticsScreen() {
  const colors = useColors();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const { meshRelayService } = useAppServices();
  const isDark = (useColorScheme() ?? "light") === "dark";

  const [caps, setCaps] = useState<MeshCapabilities | null>(null);
  const [snap, setSnap] = useState<MeshServiceSnapshot | null>(() =>
    meshRelayService ? meshRelayService.getSnapshot() : null,
  );
  const [stats, setStats] = useState<MeshRelayStats | null>(null);
  const [lastPing, setLastPing] = useState<MeshDiagnosticsPingResult | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (!meshRelayService) return;
    const [c, st] = await Promise.all([
      meshRelayService.getCapabilities().catch(() => null),
      meshRelayService.getStats().catch(() => null),
    ]);
    await meshRelayService.refreshPeers().catch(() => undefined);
    if (c) setCaps(c);
    if (st) setStats(st);
    setSnap(meshRelayService.getSnapshot());
  }, [meshRelayService]);

  useEffect(() => {
    if (!meshRelayService) return;
    let alive = true;
    void (async () => {
      const [c, st] = await Promise.all([
        meshRelayService.getCapabilities().catch(() => null),
        meshRelayService.getStats().catch(() => null),
      ]);
      await meshRelayService.refreshPeers().catch(() => undefined);
      if (!alive) return;
      if (c) setCaps(c);
      if (st) setStats(st);
      setSnap(meshRelayService.getSnapshot());
    })();
    return () => {
      alive = false;
    };
  }, [meshRelayService]);
  useEffect(() => {
    if (!meshRelayService) return;
    return meshRelayService.subscribe(setSnap);
  }, [meshRelayService]);

  const handleDiscoverable = async () => {
    if (!meshRelayService) return;
    setNotice(null);
    const ok = await meshRelayService.makeBluetoothDiscoverable(120);
    setNotice(
      ok
        ? "Bluetooth discoverable request sent (2 minutes)."
        : "Bluetooth discoverable is not supported on this platform.",
    );
  };

  const handlePing = async (peerId: string) => {
    if (!meshRelayService) return;
    setNotice(null);
    try {
      const result = await meshRelayService.sendDiagnosticsPing(peerId);
      setLastPing(result);
    } catch (err) {
      setNotice(`Ping failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleToggleOverride = async () => {
    if (!meshRelayService || !snap) return;
    await meshRelayService.setManualOverride(!snap.manualOverrideActive);
    await refresh();
  };

  const cardStyle = [
    styles.card,
    {
      backgroundColor: colors.surfaceElevated,
      borderColor: colors.surfaceBorder,
    },
  ];

  return (
    <ThemedView style={styles.container}>
      <ScrollView contentContainerStyle={styles.scroll}>
        <View style={cardStyle} testID="mesh-diag-capabilities">
          <ThemedText type="defaultSemiBold">Native Capabilities</ThemedText>
          <ThemedText style={[styles.sub, { color: colors.textMuted }]}>
            Platform: {caps?.platform ?? "loading..."} · Radios:{" "}
            {snap?.active ? "Running" : "Stopped"}
          </ThemedText>
          {(["lan", "wifi_direct", "classic_bt", "ble"] as MeshTransportKind[]).map(
            (kind) => {
              const supported = caps?.supportedTransports.includes(kind) ?? false;
              const reason = caps?.unsupportedTransports[kind];
              return (
                <View key={kind} style={styles.capRow}>
                  <MaterialIcons
                    name={supported ? "check-circle" : "cancel"}
                    size={18}
                    color={supported ? colors.success : colors.textMuted}
                  />
                  <View style={styles.capText}>
                    <ThemedText style={styles.itemTitle}>
                      {TRANSPORT_LABELS[kind]}
                    </ThemedText>
                    {reason ? (
                      <ThemedText
                        lightColor={colors.textMuted}
                        darkColor={colors.textMuted}
                        style={styles.small}
                      >
                        {reason}
                      </ThemedText>
                    ) : null}
                  </View>
                </View>
              );
            },
          )}
        </View>

        <View style={cardStyle} testID="mesh-diag-controls">
          <ThemedText type="defaultSemiBold">Field Test Controls</ThemedText>
          <View style={styles.buttonRow}>
            <ScalePressable
              testID="mesh-diag-override-btn"
              onPress={() => void handleToggleOverride()}
              style={styles.primaryBtn}
            >
              <ThemedText style={styles.primaryBtnText}>
                {snap?.manualOverrideActive
                  ? "Stop Test Override"
                  : "Force Radios On (Test)"}
              </ThemedText>
            </ScalePressable>
            <ScalePressable
              testID="mesh-diag-discoverable-btn"
              onPress={() => void handleDiscoverable()}
              style={[
                styles.secondaryBtn,
                { borderColor: colors.surfaceBorder },
              ]}
            >
              <ThemedText style={styles.secondaryBtnText}>
                Make Bluetooth Discoverable (2 min)
              </ThemedText>
            </ScalePressable>
          </View>
          {notice ? (
            <ThemedText style={styles.notice} testID="mesh-diag-notice">
              {notice}
            </ThemedText>
          ) : null}
          {lastPing ? (
            <ThemedText style={styles.notice} testID="mesh-diag-ping-result">
              Last ping to {lastPing.peerId}: {lastPing.sentBytes} B via{" "}
              {lastPing.transport} in {lastPing.elapsedMs} ms
            </ThemedText>
          ) : null}
        </View>

        <View style={cardStyle} testID="mesh-diag-peers">
          <ThemedText type="defaultSemiBold">
            Discovered Peers ({snap?.peers.length ?? 0})
          </ThemedText>
          {!snap || snap.peers.length === 0 ? (
            <ThemedText style={[styles.sub, { color: colors.textMuted }]}>
              No nearby GDOT-chat peers discovered yet. Connect two phones to the same
              Wi-Fi/hotspot or enable Bluetooth and Mesh on both phones.
            </ThemedText>
          ) : (
            snap.peers.map((peer) => (
              <View
                key={peer.peerId}
                style={[
                  styles.peerRow,
                  { borderColor: colors.surfaceBorder },
                ]}
              >
                <View style={styles.peerInfo}>
                  <ThemedText type="defaultSemiBold">
                    {peer.displayHint ?? peer.peerId}
                  </ThemedText>
                  <ThemedText
                    lightColor={colors.textMuted}
                    darkColor={colors.textMuted}
                    style={styles.small}
                  >
                    Links: {peer.transports.join(", ")}
                    {peer.isHotspotHost ? " · Hotspot Host" : ""}
                    {peer.pairedClassicBt ? " · Paired BT" : ""}
                    {peer.lanAddress ? ` · ${peer.lanAddress}` : ""}
                  </ThemedText>
                </View>
                <ScalePressable
                  testID={"mesh-diag-ping-" + peer.peerId}
                  onPress={() => void handlePing(peer.peerId)}
                  style={styles.pingBtn}
                >
                  <ThemedText style={styles.pingBtnText}>Ping</ThemedText>
                </ScalePressable>
              </View>
            ))
          )}
        </View>

        <View style={cardStyle} testID="mesh-diag-stats">
          <ThemedText type="defaultSemiBold">Relay Queue Stats</ThemedText>
          {stats ? (
            <View style={styles.statGrid}>
              <ThemedText style={styles.small}>
                Own queued: {stats.ownQueuedCount} ({formatBytes(stats.ownQueuedBytes)})
              </ThemedText>
              <ThemedText style={styles.small}>
                Relayed text: {stats.relayedTextCount} (
                {formatBytes(stats.relayedTextBytes)})
              </ThemedText>
              <ThemedText style={styles.small}>
                Relayed media: {stats.relayedMediaCount} (
                {formatBytes(stats.relayedMediaBytes)})
              </ThemedText>
              <ThemedText style={styles.small}>
                Seen envelopes: {stats.seenCount} · Active media transfers:{" "}
                {stats.activeMediaTransfers}
              </ThemedText>
            </View>
          ) : (
            <ThemedText style={[styles.sub, { color: colors.textMuted }]}>
              Loading stats...
            </ThemedText>
          )}
        </View>
      </ScrollView>
    </ThemedView>
  );
}

const createStyles = (colors: AppColorScheme) => StyleSheet.create({
  container: { flex: 1 },
  scroll: { padding: 16, gap: 14 },
  card: {
    borderRadius: 16,
    borderWidth: 1,
    padding: 16,
    gap: 10,
  },
  sub: { fontSize: 12.5, lineHeight: 18 },
  small: { fontSize: 12, lineHeight: 17 },
  itemTitle: { fontSize: 13.5, fontWeight: "500" },
  capRow: { flexDirection: "row", alignItems: "flex-start", gap: 8 },
  capText: { flex: 1, gap: 2 },
  buttonRow: { gap: 8 },
  primaryBtn: {
    backgroundColor: colors.tint,
    borderRadius: 10,
    paddingVertical: 10,
    paddingHorizontal: 14,
    alignItems: "center",
  },
  primaryBtnText: { color: colors.onTint, fontSize: 13.5, fontWeight: "600" },
  secondaryBtn: {
    borderWidth: 1,
    borderRadius: 10,
    paddingVertical: 10,
    paddingHorizontal: 14,
    alignItems: "center",
  },
  secondaryBtnText: { fontSize: 13.5, fontWeight: "500" },
  notice: { fontSize: 12.5, color: colors.tint },
  peerRow: {
    flexDirection: "row",
    alignItems: "center",
    borderTopWidth: 1,
    paddingTop: 10,
    gap: 10,
  },
  peerInfo: { flex: 1, gap: 2 },
  pingBtn: {
    backgroundColor: colors.tint,
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 7,
  },
  pingBtnText: { color: colors.onTint, fontSize: 12.5, fontWeight: "600" },
  statGrid: { gap: 4 },
});

