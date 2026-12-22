/**
 * Chats banner (P2-13): another active device asked this phone to co-sign removing a third device
 * → tap to open Devices and approve or dismiss.
 */
import type { AppColorScheme } from "@/constants/theme";
import { useColors } from "@/stores/theme-store";
import { type Href, useRouter } from "expo-router";
import React, { useMemo } from "react";
import { StyleSheet } from "react-native";
import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";

import { ThemedText } from "@/components/themed-text";
import { ScalePressable } from "@/components/ui/scale-pressable";
import type { IncomingRemoval, RemovalCosignState } from "@/lib/identity/removal-cosign-service";
import { useAppServices } from "@/lib/services/app-services-context";

const EMPTY_REMOVAL_STORE = createStore<RemovalCosignState>(() => ({ incoming: [] }));

export function removalCosignBannerText(incoming: IncomingRemoval[]): string | null {
  const n = incoming.length;
  if (n === 0) return null;
  return n === 1
    ? "Another device requested approval to remove a device. Tap to review."
    : `${n} device removal requests are waiting for your approval. Tap to review.`;
}

export function RemovalCosignBanner() {
  const colors = useColors();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const router = useRouter();
  const services = useAppServices();
  const state = useStore(services.removalCosignService?.store ?? EMPTY_REMOVAL_STORE);
  const text = removalCosignBannerText(state.incoming);
  if (!text) return null;
  return (
    <ScalePressable
      testID="removal-cosign-banner"
      accessibilityRole="button"
      style={styles.banner}
      onPress={() => router.push("/devices" as Href)}
    >
      <ThemedText style={styles.text}>{text}</ThemedText>
    </ScalePressable>
  );
}

const createStyles = (colors: AppColorScheme) =>
  StyleSheet.create({
    banner: {
      backgroundColor: colors.warningSurface,
      borderColor: colors.warning,
      borderWidth: 1,
      borderRadius: 12,
      padding: 12,
      marginVertical: 6,
    },
    text: { fontSize: 14, lineHeight: 20 },
  });
