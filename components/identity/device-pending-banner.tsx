/**
 * Chats banner (Phase 1 step 8): this phone is still PENDING (no messages until a time), or another
 * of your devices is pending / waiting for your co-approval → tap to open Devices (cancel or approve).
 */
import type { AppColorScheme } from "@/constants/theme";
import { useColors } from "@/stores/theme-store";
import { type Href, useRouter } from "expo-router";
import React, { useMemo } from "react";
import { StyleSheet } from "react-native";
import { useStore } from "zustand";

import { ThemedText } from "@/components/themed-text";
import { ScalePressable } from "@/components/ui/scale-pressable";
import type { DeviceLinkState } from "@/lib/identity/device-link-service";
import { formatActivation } from "@/lib/identity/device-name";
import { useAppServices } from "@/lib/services/app-services-context";

export function devicePendingBannerText(s: DeviceLinkState): string | null {
  if (s.thisDevice?.state === "PENDING" && s.thisDevice.activatesAt)
    return `This phone becomes active on ${formatActivation(s.thisDevice.activatesAt)}. Until then you won't receive messages here.`;
  if (s.cosignRequests.length > 0) return "A new device is waiting for your approval. Tap to review.";
  if (s.thisDevice?.state === "ACTIVE" && s.pendingOthers.length > 0) {
    const n = s.pendingOthers.length;
    return n === 1
      ? "A new device was added to your account and becomes active after its waiting time. Not you? Tap to cancel it."
      : `${n} new devices were added to your account. Not you? Tap to cancel them.`;
  }
  return null;
}

export function DevicePendingBanner() {
  const colors = useColors();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const router = useRouter();
  const { deviceLinkService } = useAppServices();
  const state = useStore(deviceLinkService.store);
  const text = devicePendingBannerText(state);
  if (!text) return null;
  return (
    <ScalePressable testID="device-pending-banner" accessibilityRole="button" style={styles.banner} onPress={() => router.push("/devices" as Href)}>
      <ThemedText style={styles.text}>{text}</ThemedText>
    </ScalePressable>
  );
}

const createStyles = (colors: AppColorScheme) => StyleSheet.create({
  banner: { backgroundColor: colors.warningSurface, borderColor: colors.warning, borderWidth: 1, borderRadius: 12, padding: 12, marginVertical: 6 },
  text: { fontSize: 14, lineHeight: 20 },
});
