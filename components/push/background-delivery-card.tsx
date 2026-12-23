/**
 * Round 5 — Settings card for background message delivery & automatic intranet fallback.
 * Modes: Auto (default), Direct / Intranet (zero Google), Off.
 * Also displays live transport status and Android/Samsung One UI battery-exemption guidance.
 */
import type { AppColorScheme } from "@/constants/theme";
import { useColors } from "@/stores/theme-store";
import MaterialIcons from "@expo/vector-icons/MaterialIcons";
import React, { useEffect, useState , useMemo } from "react";
import { StyleSheet, View } from "react-native";

import { ThemedText } from "@/components/themed-text";
import { ScalePressable } from "@/components/ui/scale-pressable";
import { useColorScheme } from "@/hooks/use-color-scheme";
import type { PushMode, PushTransportState } from "@/lib/push/push-transport";
import { useAppServices } from "@/lib/services/app-services-context";

const MODES: { id: PushMode; label: string; hint: string }[] = [
  { id: "auto", label: "Auto", hint: "Uses direct intranet connection automatically if Google Push is unavailable" },
  { id: "direct", label: "Direct / Intranet", hint: "Always connects directly to your server (zero Google)" },
  { id: "off", label: "Off", hint: "Syncs only when the app is open" },
];

export function BackgroundDeliveryCard() {
  const colors = useColors();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const { pushController } = useAppServices();
  const isDark = (useColorScheme() ?? "light") === "dark";
  const fallbackState: PushTransportState = {
    mode: "auto",
    activeTransport: "off",
    fcmConfigured: false,
    fallbackReason: null,
    lastProbeAt: null,
    supported: false,
    batteryExempt: false,
  };
  const [state, setState] = useState<PushTransportState>(() => pushController?.getState() ?? fallbackState);
  const [prevController, setPrevController] = useState(pushController);
  if (pushController !== prevController) {
    setPrevController(pushController);
    setState(pushController?.getState() ?? fallbackState);
  }
  useEffect(() => {
    if (!pushController) return undefined;
    return pushController.subscribe(setState);
  }, [pushController]);

  const activeLabel = (() => {
    if (state.activeTransport === "direct_ws") return "Active: Direct / Intranet WebSocket";
    if (state.activeTransport === "fcm") return "Active: Google Push (FCM)";
    return "Active: Foreground only (Off)";
  })();

  return (
    <View
      testID="settings-background-delivery-card"
      style={[
        styles.card,
        {
          backgroundColor: colors.surfaceElevated,
          borderColor: colors.surfaceBorder,
        },
      ]}
    >
      <View style={styles.header}>
        <MaterialIcons name="notifications-active" size={24} color={colors.tint} />
        <View style={styles.copy}>
          <ThemedText type="defaultSemiBold">Background delivery</ThemedText>
          <ThemedText
            testID="settings-bg-transport-status"
            lightColor={colors.textMuted}
            darkColor={colors.textMuted}
            style={styles.subtitle}
          >
            {activeLabel}
            {state.fallbackReason && state.mode === "auto"
              ? ` (${state.fallbackReason})`
              : ""}
          </ThemedText>
        </View>
      </View>

      <View style={styles.modeRow}>
        {MODES.map((m) => {
          const selected = state.mode === m.id;
          return (
            <ScalePressable
              key={m.id}
              testID={`bg-mode-${m.id}`}
              accessibilityRole="button"
              onPress={() => void pushController?.setMode(m.id)}
              style={[
                styles.modePill,
                {
                  backgroundColor: selected
                    ? colors.tint : colors.backgroundSecondary,
                },
              ]}
            >
              <ThemedText
                style={[
                  styles.modePillText,
                  { color: selected ? colors.onTint : colors.text },
                ]}
              >
                {m.label}
              </ThemedText>
            </ScalePressable>
          );
        })}
      </View>

      <ThemedText lightColor={colors.textMuted} darkColor={colors.textMuted} style={styles.hint}>
        {MODES.find((m) => m.id === state.mode)?.hint}
      </ThemedText>

      {state.supported ? (
        <View
          testID="settings-battery-guidance"
          style={[
            styles.batteryBox,
            {
              backgroundColor: colors.infoSurface,
              borderColor: colors.infoBorder,
            },
          ]}
        >
          <View style={styles.copy}>
            <ThemedText type="defaultSemiBold" style={styles.batteryTitle}>
              {state.batteryExempt
                ? "Battery optimization: Unrestricted"
                : "Keep messages arriving reliably (Samsung One UI / Android)"}
            </ThemedText>
            <ThemedText lightColor={colors.textMuted} darkColor={colors.textMuted} style={styles.hint}>
              {state.batteryExempt
                ? "GDOT-chat is exempted from Android battery sleep."
                : "Set Battery to Unrestricted (Settings → Apps → GDOT-chat → Battery → Unrestricted) so Android does not pause direct delivery."}
            </ThemedText>
          </View>
          {!state.batteryExempt ? (
            <ScalePressable
              testID="settings-battery-exempt-btn"
              accessibilityRole="button"
              onPress={() => void pushController?.requestBatteryExemption()}
              style={styles.batteryBtn}
            >
              <ThemedText style={styles.batteryBtnText}>Allow unrestricted battery</ThemedText>
            </ScalePressable>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

const createStyles = (colors: AppColorScheme) => StyleSheet.create({
  card: { borderWidth: 1, borderRadius: 26, padding: 18, gap: 12 },
  header: { flexDirection: "row", alignItems: "flex-start", gap: 12 },
  copy: { flex: 1, gap: 4 },
  subtitle: { fontSize: 13, lineHeight: 18 },
  modeRow: { flexDirection: "row", gap: 8, flexWrap: "wrap" },
  modePill: { borderRadius: 14, paddingVertical: 8, paddingHorizontal: 12 },
  modePillText: { fontSize: 13, fontWeight: "600" },
  hint: { fontSize: 12, lineHeight: 17 },
  batteryBox: { borderWidth: 1, borderRadius: 16, padding: 12, gap: 8 },
  batteryTitle: { fontSize: 13 },
  batteryBtn: {
    alignSelf: "flex-start",
    backgroundColor: colors.tint,
    borderRadius: 12,
    paddingVertical: 8,
    paddingHorizontal: 12,
  },
  batteryBtnText: { color: colors.onTint, fontSize: 13, fontWeight: "600" },
});
