/**
 * Round 8 — Subtle offline-mesh status banner shared by ChatRoom (1:1) and GroupRoom (groups).
 */
import { useColors } from "@/stores/theme-store";
import MaterialIcons from "@expo/vector-icons/MaterialIcons";
import React, { useEffect, useState } from "react";
import { StyleSheet, View } from "react-native";

import { ThemedText } from "@/components/themed-text";
import { useColorScheme } from "@/hooks/use-color-scheme";
import type { MeshServiceSnapshot } from "@/lib/mesh/mesh-relay-service";
import { useAppServices } from "@/lib/services/app-services-context";

export function MeshOfflineBanner() {
  const colors = useColors();
  const { meshRelayService } = useAppServices();
  const isDark = (useColorScheme() ?? "light") === "dark";
  const [snap, setSnap] = useState<MeshServiceSnapshot | null>(() =>
    meshRelayService ? meshRelayService.getSnapshot() : null,
  );
  const [prevMeshService, setPrevMeshService] = useState(meshRelayService);
  if (meshRelayService !== prevMeshService) {
    setPrevMeshService(meshRelayService);
    setSnap(meshRelayService ? meshRelayService.getSnapshot() : null);
  }
  useEffect(() => {
    if (!meshRelayService) return;
    return meshRelayService.subscribe(setSnap);
  }, [meshRelayService]);

  if (!snap || !snap.settings.enabled || !snap.active) {
    return null;
  }

  const peerCount = snap.peers.length;
  const label =
    peerCount > 0
      ? `Offline Mesh active · ${peerCount} nearby ${peerCount === 1 ? "peer" : "peers"}`
      : "Offline Mesh active · Searching for nearby peers";

  return (
    <View
      testID="mesh-offline-banner"
      style={[
        styles.banner,
        {
          backgroundColor: colors.infoSurface,
          borderColor: colors.infoBorder,
        },
      ]}
    >
      <MaterialIcons
        name="hub"
        size={16}
        color={colors.tint}
      />
      <ThemedText
        style={[styles.text, { color: colors.text }]}
      >
        {label}
      </ThemedText>
    </View>
  );
}

const styles = StyleSheet.create({
  banner: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderTopWidth: 1,
    borderBottomWidth: 1,
  },
  text: {
    fontSize: 12.5,
    fontWeight: "600",
    flex: 1,
  },
});

