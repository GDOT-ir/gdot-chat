/**
 * Step 11 & Round 5: full-screen blocking states (lib/app-gate). Rendered over the whole app:
 *  - the server refused this version (426) → "Update required" with self-hosted update action;
 *  - a release build without the pinned key-transparency key → "This build is not configured".
 * Nothing else is usable while a gate is up (no chat could be trusted / reach the server).
 */
import type { AppColorScheme } from "@/constants/theme";
import { useColors } from "@/stores/theme-store";
import React, { useEffect, useState, useSyncExternalStore , useMemo } from "react";
import { ActivityIndicator, Pressable, StyleSheet, View } from "react-native";

import { ProfileEscape } from "@/components/servers/profile-escape";
import { ThemedText } from "@/components/themed-text";
import { checkKtKeyConfigured, getAppGateState, subscribeAppGate, type AppGateState } from "@/lib/app-gate/app-gate";
import { CLIENT_VERSION } from "@/lib/config";
import { activeProfile } from "@/lib/servers/active-profile";
import { useAppServices } from "@/lib/services/app-services-context";
import type { UpdateState } from "@/lib/updates/update-service";

export function AppGate({
  ktPublicKeyBase64,
  isDev,
  checkMinVersion,
  children,
}: {
  ktPublicKeyBase64: string | null;
  isDev: boolean;
  /** P2-15: optional offline-safe startup check (GET /v1/server/info); run once on mount, errors ignored. */
  checkMinVersion?: () => Promise<unknown>;
  children: React.ReactNode;
}) {
  const colors = useColors();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const { updateService } = useAppServices();
  const gateState = useSyncExternalStore(subscribeAppGate, getAppGateState, getAppGateState);
  const ktState = useMemo(() => checkKtKeyConfigured(ktPublicKeyBase64, isDev), [ktPublicKeyBase64, isDev]);
  const state: AppGateState = gateState.kind === "OK" ? ktState : gateState;
  const fallbackUpdateState: UpdateState = {
    status: "idle",
    currentVersionName: CLIENT_VERSION,
    currentVersionCode: 1,
    available: null,
    downloadedPath: null,
    lastCheckedAt: null,
    error: null,
    supported: false,
  };
  const [updateState, setUpdateState] = useState<UpdateState>(() => updateService?.getState() ?? fallbackUpdateState);
  const [prevUpdateService, setPrevUpdateService] = useState(updateService);
  if (updateService !== prevUpdateService) {
    setPrevUpdateService(updateService);
    setUpdateState(updateService?.getState() ?? fallbackUpdateState);
  }
  useEffect(() => {
    if (!updateService) return undefined;
    return updateService.subscribe(setUpdateState);
  }, [updateService]);

  useEffect(() => {
    if (!checkMinVersion) return;
    void Promise.resolve()
      .then(checkMinVersion)
      .catch(() => undefined);
  }, [checkMinVersion]);

  if (state.kind === "OK") return <>{children}</>;

  const busy = updateState.status === "checking" || updateState.status === "downloading";

  const handleUpdatePress = async () => {
    if (!updateService) return;
    if (updateState.status === "ready_to_install" || updateState.status === "needs_permission") {
      await updateService.installDownloadedUpdate();
      return;
    }
    if (updateState.status === "available") {
      const next = await updateService.downloadUpdate();
      if (next.status === "ready_to_install") {
        await updateService.installDownloadedUpdate();
      }
      return;
    }
    const checked = await updateService.checkForUpdate();
    if (checked.status === "available") {
      const next = await updateService.downloadUpdate();
      if (next.status === "ready_to_install") {
        await updateService.installDownloadedUpdate();
      }
    }
  };

  const updateButtonLabel = (() => {
    if (updateState.status === "checking") return "Checking for update…";
    if (updateState.status === "downloading") return "Downloading & verifying…";
    if (updateState.status === "ready_to_install") return "Install downloaded update";
    if (updateState.status === "needs_permission") return "Allow installs & retry";
    return "Check & Download Update";
  })();

  const minVersionSuffix = state.kind === "UPGRADE_REQUIRED" && state.minVersion
    ? ` — version ${state.minVersion} or newer is needed`
    : "";

  return (
    <View style={styles.container} testID={state.kind === "UPGRADE_REQUIRED" ? "app-gate-upgrade" : "app-gate-kt-missing"}>
      {state.kind === "UPGRADE_REQUIRED" ? (
        <>
          <ThemedText type="title" style={styles.title}>
            Update required
          </ThemedText>
          <ThemedText style={styles.body}>
            {`This version of the app (${CLIENT_VERSION}) is no longer supported by the server ${activeProfile().displayName}${minVersionSuffix}. Install the latest version to keep chatting. Your messages stay on this phone.`}
          </ThemedText>

          <Pressable
            testID="app-gate-update-btn"
            accessibilityRole="button"
            disabled={busy}
            onPress={() => void handleUpdatePress()}
            style={[styles.updateBtn, { opacity: busy ? 0.65 : 1 }]}
          >
            {busy ? <ActivityIndicator size="small" color={colors.onTint} /> : null}
            <ThemedText style={styles.updateBtnText}>{updateButtonLabel}</ThemedText>
          </Pressable>

          {updateState.status === "error" && updateState.error ? (
            <ThemedText testID="app-gate-update-error" style={styles.errorText}>
              {updateState.error}
            </ThemedText>
          ) : null}
        </>
      ) : (
        <>
          <ThemedText type="title" style={styles.title}>
            This build is not configured
          </ThemedText>
          <ThemedText style={styles.body}>
            This build has no key-transparency key, so it cannot check that the server shows everyone the same devices.
            It will not run. Install an official build.
          </ThemedText>
        </>
      )}
      {/* Round 4: the block is per server — the other servers on this phone stay usable. */}
      <ProfileEscape />
    </View>
  );
}

const createStyles = (colors: AppColorScheme) => StyleSheet.create({
  container: { flex: 1, padding: 32, justifyContent: "center", gap: 16 },
  title: { textAlign: "center" },
  body: { textAlign: "center", opacity: 0.8 },
  updateBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
    backgroundColor: colors.tint,
    borderRadius: 16,
    paddingVertical: 13,
    paddingHorizontal: 20,
    alignSelf: "center",
  },
  updateBtnText: { color: colors.onTint, fontWeight: "600", fontSize: 15 },
  errorText: { textAlign: "center", color: colors.error, fontSize: 13 },
});
