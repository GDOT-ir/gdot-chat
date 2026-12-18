/**
 * Round 8 — Subtle offline-mesh status banner shared by ChatRoom (1:1) and GroupRoom (groups).
 */
import MaterialIcons from "@expo/vector-icons/MaterialIcons";
import React, { useEffect, useState } from "react";
import { StyleSheet, View } from "react-native";

import { ThemedText } from "@/components/themed-text";
import { useColorScheme } from "@/hooks/use-color-scheme";
import type { MeshServiceSnapshot } from "@/lib/mesh/mesh-relay-service";
import { useAppServices } from "@/lib/services/app-services-context";

export function MeshOfflineBanner() {
  const { meshRelayService } = useAppServices();
  const isDark = (useColorScheme() ?? "light") === "dark";
  const [snap, setSnap] = useState<MeshServiceSnapshot | null>(() =>
    meshRelayService ? meshRelayService.getSnapshot() : null,
  );

  useEffect(() => {
    if (!meshRelayService) return;
    setSnap(meshRelayService.getSnapshot());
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
          backgroundColor: isDark ? "#13293D" : "#EFF6FF",
          borderColor: isDark ? "#1E3A5F" : "#BFDBFE",
        },
      ]}
    >
      <MaterialIcons
        name="hub"
        size={16}
        color={isDark ? "#60A5FA" : "#2563EB"}
      />
      <ThemedText
        style={[styles.text, { color: isDark ? "#DBEAFE" : "#1E3A8A" }]}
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

