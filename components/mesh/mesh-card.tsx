/**
 * Round 8 — Settings card for Phone-to-Phone Mesh Fallback.
 * OFF by default behind an explicit radio-visibility warning.
 */
import { WhatsThis } from "@/components/whats-this";
import type { AppColorScheme } from "@/constants/theme";
import { useColors } from "@/stores/theme-store";
import MaterialIcons from "@expo/vector-icons/MaterialIcons";
import { useRouter } from "expo-router";
import React, { useEffect, useState , useMemo } from "react";
import { StyleSheet, View } from "react-native";

import { ThemedText } from "@/components/themed-text";
import { ScalePressable } from "@/components/ui/scale-pressable";
import { useColorScheme } from "@/hooks/use-color-scheme";
import type { MeshServiceSnapshot } from "@/lib/mesh/mesh-relay-service";
import {
  DEFAULT_MESH_SETTINGS,
  type MeshMode,
  type MeshSettings,
} from "@/lib/mesh/mesh-types";
import { useAppServices } from "@/lib/services/app-services-context";

const MB = 1024 * 1024;

const RELAY_MEDIA_CAPS: { label: string; bytes: number; id: string }[] = [
  { id: "25mb", label: "25 MB", bytes: 25 * MB },
  { id: "50mb", label: "50 MB", bytes: 50 * MB },
  { id: "200mb", label: "200 MB", bytes: 200 * MB },
  { id: "unlimited", label: "Unlimited", bytes: 0 },
];

const MODES: { id: MeshMode; label: string; hint: string }[] = [
  {
    id: "auto_fallback",
    label: "Only when offline",
    hint: "Bluetooth and Wi-Fi stay off while your server can be reached",
  },
  {
    id: "always_on",
    label: "Always on",
    hint: "Keep Bluetooth and Wi-Fi on to pass on nearby messages all the time",
  },
];

const TRANSPORTS: {
  key:
    | "enableLanHotspot"
    | "enableWifiDirect"
    | "enableMultipeer"
    | "enableClassicBt"
    | "enableBle";
  id: string;
  label: string;
}[] = [
  { key: "enableLanHotspot", id: "lan", label: "Local Wi-Fi / Hotspot" },
  { key: "enableWifiDirect", id: "wifi_direct", label: "Wi-Fi Direct" },
  { key: "enableMultipeer", id: "multipeer", label: "Apple nearby connection" },
  { key: "enableClassicBt", id: "classic_bt", label: "Bluetooth (paired)" },
  { key: "enableBle", id: "ble", label: "Bluetooth (low energy)" },
];

export type MeshCardProps = {
  /**
   * "main": the on/off switch and status (Settings). "advanced": connection options and
   * diagnostics (Settings → Advanced). "all" (default) shows everything.
   */
  part?: "all" | "main" | "advanced";
};

export function MeshCard({ part = "all" }: MeshCardProps = {}) {
  const colors = useColors();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const { meshRelayService } = useAppServices();
  const router = useRouter();
  const isDark = (useColorScheme() ?? "light") === "dark";

  const [settings, setSettings] = useState<MeshSettings>(() =>
    meshRelayService ? meshRelayService.getSettings() : { ...DEFAULT_MESH_SETTINGS },
  );
  const [snap, setSnap] = useState<MeshServiceSnapshot | null>(() =>
    meshRelayService ? meshRelayService.getSnapshot() : null,
  );
  const [prevMeshService, setPrevMeshService] = useState(meshRelayService);
  if (meshRelayService !== prevMeshService) {
    setPrevMeshService(meshRelayService);
    setSnap(meshRelayService ? meshRelayService.getSnapshot() : null);
  }
  const [showWarning, setShowWarning] = useState(false);

  useEffect(() => {
    if (!meshRelayService) return;
    void meshRelayService.loadSettings().then(setSettings).catch(() => undefined);
    return meshRelayService.subscribe((next) => {
      setSnap(next);
      setSettings(next.settings);
    });
  }, [meshRelayService]);

  const applyPatch = async (patch: Partial<MeshSettings>) => {
    if (!meshRelayService) return;
    const updated = await meshRelayService.updateSettings(patch);
    setSettings(updated);
  };

  const handleMasterPress = () => {
    if (settings.enabled) {
      setShowWarning(false);
      void applyPatch({ enabled: false });
    } else {
      setShowWarning(true);
    }
  };

  const handleConfirmEnable = () => {
    setShowWarning(false);
    void applyPatch({ enabled: true });
  };

  const peerCount = snap?.peers.length ?? 0;
  const activeCount = snap?.transportStatus.activeTransports.length ?? 0;

  return (
    <View
      testID={part === "advanced" ? "settings-mesh-advanced" : "settings-mesh-card"}
      style={[
        styles.card,
        {
          backgroundColor: colors.surfaceElevated,
          borderColor: colors.surfaceBorder,
        },
      ]}
    >
      {part === "advanced" ? (
        <ThemedText type="defaultSemiBold">Nearby offline messaging options</ThemedText>
      ) : null}
      {part === "advanced" && !settings.enabled ? (
        <ThemedText lightColor={colors.textMuted} darkColor={colors.textMuted} style={styles.hint}>
          Turn on nearby offline messaging in Settings to change these options.
        </ThemedText>
      ) : null}
      {part !== "advanced" ? (
      <View style={styles.header}>
        <MaterialIcons name="hub" size={24} color={colors.tint} />
        <View style={styles.copy}>
          <ThemedText type="defaultSemiBold">Nearby offline messaging</ThemedText>
          <WhatsThis
            testID="settings-mesh-help"
            text="Lets nearby phones pass messages to each other over Bluetooth or Wi-Fi when your server cannot be reached."
          />
          <ThemedText
            testID="settings-mesh-status"
            lightColor={colors.textMuted}
            darkColor={colors.textMuted}
            style={styles.subtitle}
          >
            {!settings.enabled
              ? "Off (recommended when you're online)"
              : snap?.active
                ? `On · ${activeCount} connection type${activeCount === 1 ? "" : "s"}, ${peerCount} nearby phone${peerCount === 1 ? "" : "s"}`
                : "Ready · turns on only if your server can't be reached"}
          </ThemedText>
        </View>
        <ScalePressable
          testID="settings-mesh-master-toggle"
          accessibilityRole="switch"
          accessibilityState={{ checked: settings.enabled }}
                    onPress={handleMasterPress}
          style={[
            styles.togglePill,
            {
              backgroundColor: settings.enabled
                ? colors.tint
                : isDark
                  ? colors.backgroundSecondary
                  : colors.backgroundSecondary,
            },
          ]}
        >
          <ThemedText
            style={[
              styles.togglePillText,
              {
                color: settings.enabled
                  ? colors.onTint
                  : isDark
                    ? colors.textSecondary
                    : colors.textSecondary,
              },
            ]}
          >
            {settings.enabled ? "On" : "Off"}
          </ThemedText>
        </ScalePressable>
      </View>

      ) : null}

      {showWarning && !settings.enabled && part !== "advanced" ? (
        <View
          testID="settings-mesh-warning"
          style={[
            styles.warningBox,
            {
              backgroundColor: colors.warningSurface,
              borderColor: colors.warningBorder,
            },
          ]}
        >
          <ThemedText type="defaultSemiBold" style={styles.warningTitle}>
            Radio visibility notice
          </ThemedText>
          <ThemedText
            lightColor={colors.warning}
            darkColor={colors.warning}
            style={styles.warningText}
          >
            Enabling Mesh lets nearby Bluetooth and Wi-Fi scanners detect that a GDOT-chat
            device is nearby while radios are active. Messages stay end-to-end encrypted with
            hourly rotating routing tags.
          </ThemedText>
          <View style={styles.warningActions} testID="settings-mesh-warning-actions">
            <ScalePressable
              testID="settings-mesh-warning-confirm"
              accessibilityRole="button"
              onPress={handleConfirmEnable}
              style={styles.confirmBtn}
            >
              <ThemedText style={styles.confirmBtnText}>Enable Mesh</ThemedText>
            </ScalePressable>
            <ScalePressable
              testID="settings-mesh-warning-cancel"
              accessibilityRole="button"
              onPress={() => setShowWarning(false)}
              style={[
                styles.cancelBtn,
                { borderColor: colors.surfaceBorder },
              ]}
            >
              <ThemedText style={styles.cancelBtnText}>Cancel</ThemedText>
            </ScalePressable>
          </View>
        </View>
      ) : null}

      {settings.enabled && part !== "main" ? (
        <>
          <View style={styles.section}>
            <ThemedText style={styles.sectionLabel}>When to turn on</ThemedText>
            <View style={styles.rowWrap}>
              {MODES.map((m) => {
                const selected = settings.mode === m.id;
                return (
                  <ScalePressable
                    key={m.id}
                    testID={"settings-mesh-mode-" + m.id}
                    accessibilityRole="button"
                    accessibilityState={{ selected }}
                                        onPress={() => void applyPatch({ mode: m.id })}
                    style={[
                      styles.chip,
                      {
                        backgroundColor: selected
                          ? colors.tint
                          : isDark
                            ? colors.backgroundSecondary
                            : colors.backgroundSecondary,
                      },
                    ]}
                  >
                    <ThemedText
                      style={[
                        styles.chipText,
                        {
                          color: selected
                            ? colors.onTint
                            : isDark
                              ? colors.text
                              : colors.text,
                        },
                      ]}
                    >
                      {m.label}
                    </ThemedText>
                  </ScalePressable>
                );
              })}
            </View>
          </View>

          <View style={styles.section}>
            <ThemedText style={styles.sectionLabel}>Connection types</ThemedText>
            <View style={styles.transportList}>
              {TRANSPORTS.map((t) => {
                const checked = settings[t.key];
                return (
                  <ScalePressable
                    key={t.id}
                    testID={"settings-mesh-transport-" + t.id}
                    accessibilityRole="switch"
                    accessibilityState={{ checked }}
                                        onPress={() => void applyPatch({ [t.key]: !checked })}
                    style={[
                      styles.transportRow,
                      {
                        backgroundColor: colors.surfaceElevated,
                        borderColor: colors.surfaceBorder,
                      },
                    ]}
                    contentStyle={styles.transportContent}
                  >
                    <ThemedText style={styles.transportLabel}>{t.label}</ThemedText>
                    <ThemedText
                      style={[
                        styles.transportState,
                        { color: checked ? colors.tint : colors.textMuted },
                      ]}
                    >
                      {checked ? "Enabled" : "Off"}
                    </ThemedText>
                  </ScalePressable>
                );
              })}
            </View>
          </View>

          <View style={styles.section}>
            <ThemedText style={styles.sectionLabel}>
              Space for files passed on for others
            </ThemedText>
            <View style={styles.rowWrap}>
              {RELAY_MEDIA_CAPS.map((cap) => {
                const selected = settings.relayMediaMaxBytes === cap.bytes;
                return (
                  <ScalePressable
                    key={cap.id}
                    testID={"settings-mesh-cap-" + cap.id}
                    accessibilityRole="button"
                    accessibilityState={{ selected }}
                                        onPress={() => void applyPatch({ relayMediaMaxBytes: cap.bytes })}
                    style={[
                      styles.chip,
                      {
                        backgroundColor: selected
                          ? colors.tint
                          : isDark
                            ? colors.backgroundSecondary
                            : colors.backgroundSecondary,
                      },
                    ]}
                  >
                    <ThemedText
                      style={[
                        styles.chipText,
                        {
                          color: selected
                            ? colors.onTint
                            : isDark
                              ? colors.text
                              : colors.text,
                        },
                      ]}
                    >
                      {cap.label}
                    </ThemedText>
                  </ScalePressable>
                );
              })}
            </View>
            <ThemedText
              lightColor={colors.textMuted}
              darkColor={colors.textMuted}
              style={styles.hint}
            >
              Only for files this phone passes on for other people. Your own direct media sends
              and receives have no file size limit.
            </ThemedText>
          </View>
        </>
      ) : null}

      {part !== "main" ? (
      <ScalePressable
        testID="settings-mesh-open-diagnostics"
        accessibilityRole="button"
        onPress={() => router.push("/mesh-diagnostics" as never)}
        style={[
          styles.diagBtn,
          { borderColor: colors.surfaceBorder },
        ]}
        contentStyle={styles.diagContent}
      >
        <MaterialIcons name="speed" size={18} color={colors.tint} />
        <ThemedText style={styles.diagBtnText}>Nearby messaging details</ThemedText>
      </ScalePressable>
      ) : null}
    </View>
  );
}

const createStyles = (colors: AppColorScheme) => StyleSheet.create({
  card: {
    borderRadius: 18,
    borderWidth: 1,
    padding: 16,
    gap: 12,
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
  },
  copy: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  subtitle: {
    fontSize: 12.5,
  },
  togglePill: {
    flexShrink: 0,
    paddingHorizontal: 14,
    paddingVertical: 7,
    borderRadius: 999,
  },
  togglePillText: {
    fontSize: 13,
    fontWeight: "600",
  },
  warningBox: {
    borderRadius: 12,
    borderWidth: 1,
    padding: 12,
    gap: 8,
  },
  warningTitle: {
    fontSize: 13.5,
  },
  warningText: {
    fontSize: 12.5,
    lineHeight: 18,
  },
  warningActions: {
    flexDirection: "row",
    flexWrap: "wrap",
    maxWidth: "100%",
    gap: 8,
    marginTop: 4,
  },
  confirmBtn: {
    flexShrink: 1,
    minWidth: 0,
    maxWidth: "100%",
    backgroundColor: colors.tint,
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 8,
  },
  confirmBtnText: {
    color: colors.onTint,
    fontSize: 13,
    fontWeight: "600",
  },
  cancelBtn: {
    flexShrink: 1,
    minWidth: 0,
    maxWidth: "100%",
    borderWidth: 1,
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 8,
  },
  cancelBtnText: {
    fontSize: 13,
    fontWeight: "500",
  },
  section: {
    gap: 8,
  },
  sectionLabel: {
    fontSize: 12.5,
    fontWeight: "600",
    opacity: 0.85,
  },
  rowWrap: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
  },
  chip: {
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 10,
  },
  chipText: {
    fontSize: 12.5,
    fontWeight: "600",
  },
  transportList: {
    gap: 6,
  },
  transportRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    borderRadius: 10,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 9,
  },
  transportContent: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    minWidth: 0,
  },
  transportLabel: {
    flex: 1,
    minWidth: 0,
    fontSize: 13,
  },
  transportState: {
    fontSize: 12.5,
    fontWeight: "600",
  },
  hint: {
    fontSize: 11.5,
    lineHeight: 16,
  },
  diagBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
    borderWidth: 1,
    borderRadius: 10,
    paddingVertical: 10,
  },
  diagContent: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
    minWidth: 0,
  },
  diagBtnText: {
    flexShrink: 1,
    minWidth: 0,
    fontSize: 13.5,
    fontWeight: "600",
    color: colors.tint,
  },
});

