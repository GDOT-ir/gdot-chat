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
import type { MeshRelayStats } from "@/lib/db/mesh-relay-store";
import type {
  MeshDiagnosticsPingResult,
  MeshServiceSnapshot,
} from "@/lib/mesh/mesh-relay-service";
import type { MeshCapabilities, MeshTransportKind } from "@/lib/mesh/mesh-types";
import { useAppServices } from "@/lib/services/app-services-context";
import { friendlyErrorMessage } from "@/lib/ui/friendly-error";

const TRANSPORT_LABELS: Record<MeshTransportKind, string> = {
  lan: "Local Wi-Fi / Hotspot LAN",
  wifi_direct: "Wi-Fi Direct",
  multipeer: "Apple nearby connection",
  classic_bt: "Bluetooth (paired)",
  ble: "Bluetooth (low energy)",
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
      setNotice(`Connection test failed: ${friendlyErrorMessage(err, "Something went wrong. Try again.", "mesh-diagnostics")}`);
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
          <ThemedText type="defaultSemiBold">This phone</ThemedText>
          <ThemedText style={[styles.sub, { color: colors.textMuted }]}>
            Platform: {caps?.platform ?? "loading..."} · Bluetooth and Wi-Fi:{" "}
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
          <ThemedText type="defaultSemiBold">Testing</ThemedText>
          <View style={styles.buttonRow}>
            <ScalePressable
              testID="mesh-diag-override-btn"
              onPress={() => void handleToggleOverride()}
              style={styles.primaryBtn}
              contentStyle={{ alignItems: "center" }}
            >
              <ThemedText style={styles.primaryBtnText}>
                {snap?.manualOverrideActive
                  ? "Stop testing"
                  : "Turn on Bluetooth and Wi-Fi for testing"}
              </ThemedText>
            </ScalePressable>
            <ScalePressable
              testID="mesh-diag-discoverable-btn"
              onPress={() => void handleDiscoverable()}
              style={[
                styles.secondaryBtn,
                { borderColor: colors.surfaceBorder },
              ]}
              contentStyle={{ alignItems: "center" }}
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
              Last connection test to {lastPing.peerId}: {lastPing.sentBytes} B via{" "}
              {lastPing.transport} in {lastPing.elapsedMs} ms
            </ThemedText>
          ) : null}
        </View>

        <View style={cardStyle} testID="mesh-diag-peers">
          <ThemedText type="defaultSemiBold">
            Nearby phones ({snap?.peers.length ?? 0})
          </ThemedText>
          {!snap || snap.peers.length === 0 ? (
            <ThemedText style={[styles.sub, { color: colors.textMuted }]}>
              No nearby Gdot Chat phones found yet. Connect two phones to the same
              Wi-Fi/hotspot or turn on Bluetooth and nearby offline messaging on both phones.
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
                    Connected via: {peer.transports.join(", ")}
                    {peer.isHotspotHost ? " · Hotspot Host" : ""}
                    {peer.pairedClassicBt ? " · paired Bluetooth" : ""}
                    {peer.lanAddress ? ` · ${peer.lanAddress}` : ""}
                  </ThemedText>
                </View>
                <ScalePressable
                  testID={"mesh-diag-ping-" + peer.peerId}
                  onPress={() => void handlePing(peer.peerId)}
                  style={styles.pingBtn}
                >
                  <ThemedText style={styles.pingBtnText}>Test connection</ThemedText>
                </ScalePressable>
              </View>
            ))
          )}
        </View>

        <View style={cardStyle} testID="mesh-diag-stats">
          <ThemedText type="defaultSemiBold">Waiting messages</ThemedText>
          {stats ? (
            <View style={styles.statGrid}>
              <ThemedText style={styles.small}>
                Your messages waiting: {stats.ownQueuedCount} ({formatBytes(stats.ownQueuedBytes)})
              </ThemedText>
              <ThemedText style={styles.small}>
                Messages passed on: {stats.relayedTextCount} (
                {formatBytes(stats.relayedTextBytes)})
              </ThemedText>
              <ThemedText style={styles.small}>
                Files passed on: {stats.relayedMediaCount} (
                {formatBytes(stats.relayedMediaBytes)})
              </ThemedText>
              <ThemedText style={styles.small}>
                Messages already seen: {stats.seenCount} · Active media transfers:{" "}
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

