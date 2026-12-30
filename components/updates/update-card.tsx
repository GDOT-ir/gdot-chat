/**
 * Round 5 — Settings card for self-hosted signed APK updates.
 * Verifies Ed25519 manifest signature against the build-time public key, enforces anti-rollback,
 * verifies SHA-256 while streaming, and hands off to Android's package installer.
 */
import type { AppColorScheme } from "@/constants/theme";
import { useColors } from "@/stores/theme-store";
import MaterialIcons from "@expo/vector-icons/MaterialIcons";
import React, { useEffect, useState , useMemo } from "react";
import { ActivityIndicator, StyleSheet, View } from "react-native";

import { ThemedText } from "@/components/themed-text";
import { ScalePressable } from "@/components/ui/scale-pressable";
import { CLIENT_VERSION } from "@/lib/config";
import { useAppServices } from "@/lib/services/app-services-context";
import type { UpdateState } from "@/lib/updates/update-service";

export function UpdateCard() {
  const colors = useColors();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const { updateService } = useAppServices();
  const fallbackState: UpdateState = {
    status: "idle",
    currentVersionName: CLIENT_VERSION,
    currentVersionCode: 1,
    available: null,
    downloadedPath: null,
    lastCheckedAt: null,
    error: null,
    supported: false,
  };
  const [state, setState] = useState<UpdateState>(() => updateService?.getState() ?? fallbackState);
  const [prevService, setPrevService] = useState(updateService);
  if (updateService !== prevService) {
    setPrevService(updateService);
    setState(updateService?.getState() ?? fallbackState);
  }
  useEffect(() => {
    if (!updateService) return undefined;
    return updateService.subscribe(setState);
  }, [updateService]);

  const busy = state.status === "checking" || state.status === "downloading";

  const handlePrimaryAction = () => {
    if (!updateService) return;
    if (state.status === "available") {
      void updateService.downloadUpdate();
    } else if (state.status === "ready_to_install" || state.status === "needs_permission") {
      void updateService.installDownloadedUpdate();
    } else {
      void updateService.checkForUpdate();
    }
  };

  const buttonLabel = (() => {
    switch (state.status) {
      case "checking":
        return "Checking…";
      case "available":
        return `Download v${state.available?.versionName ?? ""}`;
      case "downloading":
        return "Downloading & verifying…";
      case "ready_to_install":
        return "Install update";
      case "needs_permission":
        return "Allow installs & retry";
      default:
        return "Check for updates";
    }
  })();

  const statusText = (() => {
    if (state.status === "available" && state.available) {
      const notes = state.available.releaseNotes.trim();
      return `Update available: v${state.available.versionName} (build ${state.available.versionCode})${notes ? ` — ${notes}` : ""}`;
    }
    if (state.status === "up_to_date") {
      return `You are up to date (v${state.currentVersionName}, build ${state.currentVersionCode}).`;
    }
    if (state.status === "ready_to_install") {
      return "Update downloaded and checked. Ready to install.";
    }
    if (state.status === "needs_permission") {
      return "Allow GDOT-chat to install apps in Android Settings, then tap Install again.";
    }
    if (state.status === "error" && state.error) {
      return state.error;
    }
    return `Current version: v${state.currentVersionName} (build ${state.currentVersionCode}). Updates are checked to make sure they come from your server.`;
  })();

  return (
    <View
      testID="settings-update-card"
      style={[
        styles.card,
        {
          backgroundColor: colors.surfaceElevated,
          borderColor: colors.surfaceBorder,
        },
      ]}
    >
      <View style={styles.header}>
        <MaterialIcons name="system-update" size={24} color={colors.tint} />
        <View style={styles.copy}>
          <ThemedText type="defaultSemiBold">App Updates</ThemedText>
          <ThemedText
            testID="settings-update-status"
            lightColor={state.status === "error" ? colors.error : colors.textMuted}
            darkColor={state.status === "error" ? colors.error : colors.textMuted}
            style={styles.subtitle}
          >
            {statusText}
          </ThemedText>
        </View>
      </View>

      <ScalePressable
        testID="settings-update-action"
        contentStyle={styles.buttonContent}
        accessibilityRole="button"
        disabled={busy}
        onPress={handlePrimaryAction}
        style={[
          styles.button,
          { backgroundColor: busy ? colors.textMuted : colors.tint },
        ]}
      >
        {busy ? <ActivityIndicator size="small" color={colors.onTint} /> : null}
        <ThemedText style={styles.buttonText}>{buttonLabel}</ThemedText>
      </ScalePressable>
    </View>
  );
}

const createStyles = (colors: AppColorScheme) => StyleSheet.create({
  card: { borderWidth: 1, borderRadius: 18, padding: 18, gap: 12 },
  header: { flexDirection: "row", alignItems: "flex-start", gap: 12 },
  copy: { flex: 1, minWidth: 0, gap: 4 },
  subtitle: { fontSize: 13, lineHeight: 18 },
  button: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
    borderRadius: 16,
    paddingVertical: 11,
    paddingHorizontal: 16,
  },
  buttonContent: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 8, minWidth: 0 },
  buttonText: { flexShrink: 1, minWidth: 0,  color: colors.onTint, fontWeight: "600", fontSize: 14 },
});
