/**
 * Your devices (Phase 1 step 8): every device on the account with its state; PENDING devices show
 * when they become active and can be cancelled (veto) from any active device; co-sign requests
 * from another of your devices are reviewed here; any other device can be removed with the
 * recovery code — or, when the account's approval rules allow it, by two other devices (one asks,
 * the other approves here). "Device approval rules" opens the policy screen (round 9). This phone's Signal identity key can be rotated with the recovery code (step 10):
 * contacts see "device key rotated by owner" and resume after accepting the new safety number.
 */
import type { AppColorScheme } from "@/constants/theme";
import { type Href, useRouter } from "expo-router";
import React, { useEffect, useState , useMemo } from "react";
import { ActivityIndicator, Alert, Modal, RefreshControl, ScrollView, StyleSheet, View } from "react-native";

import { TextInput } from "@/components/ui/activity-text-input";
import { useStore } from "zustand";

import { ThemedText } from "@/components/themed-text";
import { ScalePressable } from "@/components/ui/scale-pressable";
import { approverDepsFromServices, renameDeviceFromServices, revokeDeviceFromServices, rotateUskFromServices } from "@/lib/auth/link-flows";
import { checkCosignRequest, cosignLink, vetoDevice } from "@/lib/identity/device-linking";
import { removalByDevicesEligibility } from "@/lib/identity/device-list";
import type { OwnDeviceView } from "@/lib/identity/device-link-service";
import { rotateIdentityKeyWithServices } from "@/lib/identity/identity-rotation-flow";
import { formatActivation, formatCountdown } from "@/lib/identity/device-name";
import { parseRecoveryPhrase } from "@/lib/identity/recovery-code";
import { useAppServices } from "@/lib/services/app-services-context";
import { useColors } from "@/stores/theme-store";
import { CLIENT_VERSION } from "@/lib/config";
import { isOlderVersion } from "@/lib/version/semver";
import type { HistoryPhase } from "@/lib/history/history-transfer-service";

const TICK_MS = 30_000;

/** P2-12: why "Remove with another device instead" is not offered, shown inside the remove dialog. */
export const REMOVAL_BLOCKED_NOTE = {
  NEED_THIRD_DEVICE: "Two-device removal needs a third active device to co-sign (a device can't approve its own removal). Use your 24 recovery words above to remove this device.",
  ENDORSED_OTHERS: "This device approved another device that is still in your list, so two devices can't remove it. Remove that device first, or use your 24 recovery words above.",
} as const;
const HISTORY_RUNNING: HistoryPhase[] = ["waiting", "sending", "receiving", "finishing", "paused"];

export default function DevicesScreen() {
  const router = useRouter();
  const services = useAppServices();
  const svc = services.deviceLinkService;
  const colors = useColors();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const state = useStore(svc.store);
  const removalSvc = services.removalCosignService;
  const removalRequests = useStore(removalSvc.store, (s) => s.incoming);
  const [now, setNow] = useState(() => Date.now());
  const [busy, setBusy] = useState(false);
  const [removeTarget, setRemoveTarget] = useState<OwnDeviceView | null>(null);
  const [rotating, setRotating] = useState(false);
  const [rotatingUsk, setRotatingUsk] = useState(false);
  const [renameTarget, setRenameTarget] = useState<OwnDeviceView | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [words, setWords] = useState("");
  const [passphrase, setPassphrase] = useState("");
  const history = useStore(services.historyTransfer.ui);
  const removalCheck = removeTarget && state.thisDevice
    ? removalByDevicesEligibility({ policy: state.policy, devices: state.devices, ownDeviceId: state.thisDevice.deviceId, targetDeviceId: removeTarget.deviceId })
    : null;

  useEffect(() => {
    void svc.refresh();
    const h = setInterval(() => setNow(Date.now()), TICK_MS);
    return () => clearInterval(h);
  }, [svc]);

  const run = async (fn: () => Promise<unknown>, failTitle: string) => {
    setBusy(true);
    try {
      await fn();
      await svc.refresh();
      return true;
    } catch (e) {
      Alert.alert(failTitle, e instanceof Error ? e.message : "Try again.");
      return false;
    } finally {
      setBusy(false);
    }
  };

  const onVeto = (d: OwnDeviceView) =>
    Alert.alert("Cancel this device?", `“${d.name ?? "Unnamed device"}” will be removed and will never become active.`, [
      { text: "Keep", style: "cancel" },
      {
        text: "Cancel device",
        style: "destructive",
        onPress: () =>
          void run(async () => {
            const deps = await approverDepsFromServices(services);
            await vetoDevice({ ...deps, submit: services.accountsApi }, d.deviceId);
          }, "Could not cancel"),
      },
    ]);

  const onReviewCosign = (index: number) =>
    void (async () => {
      const req = state.cosignRequests[index];
      if (!req) return;
      setBusy(true);
      let check;
      try {
        check = await checkCosignRequest(await approverDepsFromServices(services), req);
      } catch (e) {
        Alert.alert("Don't approve", e instanceof Error ? e.message : "This request is not valid.");
        return;
      } finally {
        setBusy(false);
      }
      Alert.alert("Approve new device now?", "Another of your devices asked to add a new device right away. Only approve if you started this.", [
        { text: "Not now", style: "cancel" },
        {
          text: "Approve",
          onPress: () => void run(async () => cosignLink(await approverDepsFromServices(services), check), "Could not approve"),
        },
      ]);
    })();

  const onConfirmRemove = async () => {
    if (!removeTarget) return;
    let entropy: Uint8Array;
    try {
      entropy = parseRecoveryPhrase(words);
    } catch (e) {
      Alert.alert("Recovery code", e instanceof Error ? e.message : "Check the 24 words.");
      return;
    }
    const ok = await run(async () => {
      try {
        await revokeDeviceFromServices(services, removeTarget.deviceId, { entropy, passphrase });
      } finally {
        entropy.fill(0);
      }
    }, "Could not remove");
    if (ok) {
      setRemoveTarget(null);
      setWords("");
      setPassphrase("");
    }
  };

  const onAskTwoDevices = async () => {
    if (!removeTarget) return;
    const target = removeTarget;
    const ok = await run(async () => {
      const asked = await removalSvc.request(target.deviceId);
      Alert.alert("Waiting for another device", `We asked ${asked === 1 ? "1 other device" : `${asked} other devices`}. Open Devices on one of them and approve the removal there.`);
    }, "Could not ask");
    if (ok) closeModal();
  };

  const onReviewRemoval = (r: { requestId: string; targetDeviceId: string }) => {
    const target = state.devices.find((x) => x.deviceId === r.targetDeviceId);
    Alert.alert(
      `Remove “${target?.name ?? "a device"}”?`,
      "Another of your devices asked to remove it. Only approve if you started this. Your recovery code is not needed.",
      [
        { text: "Not now", style: "cancel", onPress: () => removalSvc.dismiss(r.requestId) },
        { text: "Approve removal", style: "destructive", onPress: () => void run(() => removalSvc.approve(r.requestId), "Could not remove") },
      ],
    );
  };

  const closeModal = () => {
    setRemoveTarget(null);
    setRotating(false);
    setRotatingUsk(false);
    setWords("");
    setPassphrase("");
  };

  const openRenameModal = (d: OwnDeviceView) => {
    setRenameTarget(d);
    setRenameValue(d.name ?? "");
  };

  const closeRenameModal = () => {
    setRenameTarget(null);
    setRenameValue("");
  };

  const onConfirmRename = async () => {
    if (!renameTarget) return;
    const trimmed = renameValue.trim();
    if (!trimmed) {
      Alert.alert("Device name", "Enter a device name.");
      return;
    }
    const ok = await run(async () => {
      await renameDeviceFromServices(services, renameTarget.deviceId, trimmed);
    }, "Could not rename");
    if (ok) closeRenameModal();
  };

  const onConfirmRotateUsk = async () => {
    let entropy: Uint8Array;
    try {
      entropy = parseRecoveryPhrase(words);
    } catch (e) {
      Alert.alert("Recovery code", e instanceof Error ? e.message : "Check the 24 words.");
      return;
    }
    const ok = await run(async () => {
      try {
        await rotateUskFromServices(services, { entropy, passphrase });
      } finally {
        entropy.fill(0);
      }
    }, "Could not rotate account key");
    if (ok) {
      closeModal();
      Alert.alert(
        "Account key rotated",
        "Your account now uses a new USK and your device names have been re-encrypted. Your 24-word recovery code did not change. Other devices get the new key automatically (offline ones when they come back online).",
      );
    }
  };

  const onConfirmRotate = async () => {
    let entropy: Uint8Array;
    try {
      entropy = parseRecoveryPhrase(words);
    } catch (e) {
      Alert.alert("Recovery code", e instanceof Error ? e.message : "Check the 24 words.");
      return;
    }
    const ok = await run(async () => {
      try {
        await rotateIdentityKeyWithServices(services, { entropy, passphrase });
      } finally {
        entropy.fill(0);
      }
    }, "Could not rotate the key");
    if (ok) {
      closeModal();
      Alert.alert(
        "Key rotated",
        "This phone now uses a new identity key. Your contacts will see that you rotated it and must accept the new safety number before messages continue.",
      );
    }
  };

  const thisActive = state.thisDevice?.state === "ACTIVE";
  // Round 1b: chat history can move between two ACTIVE devices, started from either phone.
  const otherActive = state.devices.filter((d) => !d.isThisDevice && d.state === "ACTIVE");
  // P2-07: another own device on an older app than this one misses newer sync / security features.
  const isOutdated = (d: OwnDeviceView) => !d.isThisDevice && d.state === "ACTIVE" && isOlderVersion(d.appVersion, CLIENT_VERSION);
  const outdatedCount = state.devices.filter(isOutdated).length;
  const openHistory = (mode: "send" | "receive", device?: string) =>
    router.push({ pathname: "/history-transfer", params: device ? { mode, device } : { mode } } as unknown as Href);
  const historyRunning = HISTORY_RUNNING.includes(history.phase);
  const onCancelHistory = () =>
    Alert.alert("Stop copying chats?", "Chats already copied to the new phone are removed again. You can start over later.", [
      { text: "Keep going", style: "cancel" },
      { text: "Stop", style: "destructive", onPress: () => void services.historyTransfer.cancel() },
    ]);

  return (
    <ScrollView contentContainerStyle={styles.container} refreshControl={<RefreshControl refreshing={!state.loaded} onRefresh={() => void svc.refresh()} />}>
      {state.error ? <ThemedText style={styles.error}>{state.error}</ThemedText> : null}
      {state.thisDevice?.state === "PENDING" && state.thisDevice.activatesAt ? (
        <View style={styles.notice} testID="devices-this-pending">
          <ThemedText type="defaultSemiBold">This phone is pending</ThemedText>
          <ThemedText style={styles.sub}>{`It becomes active on ${formatActivation(state.thisDevice.activatesAt)} (in ${formatCountdown(state.thisDevice.activatesAt, now)}). Until then it receives no messages.`}</ThemedText>
        </View>
      ) : null}

      {historyRunning ? (
        <View style={styles.notice} testID="devices-history-banner">
          <ThemedText type="defaultSemiBold">{history.phase === "paused" ? "Copying chats is paused" : history.role === "source" ? "Copying chats to your other phone…" : "Copying chats from your other phone…"}</ThemedText>
          {history.phase === "paused" ? (
            <>
              <ScalePressable testID="devices-history-resume" style={styles.smallButton} onPress={() => void services.historyTransfer.resume()}>
                <ThemedText style={styles.buttonText}>Continue</ThemedText>
              </ScalePressable>
              <ScalePressable testID="devices-history-cancel" style={styles.secondaryButton} contentStyle={{ alignItems: "center" }} onPress={onCancelHistory}>
                <ThemedText>Stop</ThemedText>
              </ScalePressable>
            </>
          ) : (
            <ScalePressable testID="devices-history-open" style={styles.smallButton} onPress={() => openHistory(history.role === "source" ? "send" : "receive")}>
              <ThemedText style={styles.buttonText}>Show progress</ThemedText>
            </ScalePressable>
          )}
        </View>
      ) : null}

      {removalRequests.map((r, i) => (
        <View key={r.requestId} style={styles.notice} testID={`removal-request-${i}`}>
          <ThemedText type="defaultSemiBold">Another device asks to remove a device</ThemedText>
          <ScalePressable testID={`removal-review-${i}`} style={styles.smallButton} disabled={busy} onPress={() => onReviewRemoval(r)}>
            <ThemedText style={styles.buttonText}>Review</ThemedText>
          </ScalePressable>
        </View>
      ))}

      {state.cosignRequests.map((r, i) => (
        <View key={r.linkId} style={styles.notice} testID={`cosign-request-${i}`}>
          <ThemedText type="defaultSemiBold">A device is waiting for your approval</ThemedText>
          <ScalePressable style={styles.smallButton} disabled={busy} onPress={() => onReviewCosign(i)}>
            <ThemedText style={styles.buttonText}>Review</ThemedText>
          </ScalePressable>
        </View>
      ))}

      {outdatedCount > 0 ? (
        <View style={styles.notice} testID="devices-outdated-notice">
          <ThemedText type="defaultSemiBold">{outdatedCount === 1 ? "A device needs an update" : `${outdatedCount} devices need an update`}</ThemedText>
          <ThemedText style={styles.sub}>{`Keep all your devices on the latest app (v${CLIENT_VERSION}) so sync and security features work everywhere.`}</ThemedText>
        </View>
      ) : null}

      {state.devices.map((d) => (
        <View key={d.deviceId} style={styles.row} testID={`device-row-${d.deviceId}`}>
          <View style={styles.rowText}>
            <ThemedText type="defaultSemiBold">{`${d.name ?? (state.hasUsk ? "Unnamed device" : state.uskStale ? "Device (name hidden until synced)" : "Device (name hidden until active)")}${d.isThisDevice ? " · this phone" : ""}`}</ThemedText>
            <ThemedText style={styles.sub}>
              {d.state === "PENDING" && d.activatesAt ? `Pending · active in ${formatCountdown(d.activatesAt, now)}` : "Active"}
            </ThemedText>
            {d.appVersion ? (
              <ThemedText style={styles.sub} testID={`device-version-${d.deviceId}`}>{`v${d.appVersion}`}</ThemedText>
            ) : null}
            {isOutdated(d) ? (
              <View style={styles.badge} testID={`device-outdated-${d.deviceId}`}>
                <ThemedText style={styles.badgeText}>Update needed</ThemedText>
              </View>
            ) : null}
          </View>
          {thisActive && state.hasUsk ? (
            <ScalePressable testID={`rename-${d.deviceId}`} style={styles.secondaryButton} contentStyle={{ alignItems: "center" }} disabled={busy} onPress={() => openRenameModal(d)}>
              <ThemedText>Rename</ThemedText>
            </ScalePressable>
          ) : null}
          {!d.isThisDevice && thisActive && d.state === "PENDING" ? (
            <ScalePressable testID={`veto-${d.deviceId}`} style={styles.dangerButton} contentStyle={{ alignItems: "center" }} disabled={busy} onPress={() => onVeto(d)}>
              <ThemedText style={styles.dangerButtonText}>Cancel</ThemedText>
            </ScalePressable>
          ) : null}
          {d.isThisDevice && thisActive ? (
            <ScalePressable testID="rotate-key" style={styles.secondaryButton} contentStyle={{ alignItems: "center" }} disabled={busy} onPress={() => setRotating(true)}>
              <ThemedText>Rotate key</ThemedText>
            </ScalePressable>
          ) : null}
          {!d.isThisDevice && thisActive && d.state === "ACTIVE" ? (
            <ScalePressable testID={`history-send-${d.deviceId}`} style={styles.secondaryButton} contentStyle={{ alignItems: "center" }} disabled={busy || historyRunning} onPress={() => openHistory("send", d.deviceId)}>
              <ThemedText>Send chats</ThemedText>
            </ScalePressable>
          ) : null}
          {!d.isThisDevice ? (
            <ScalePressable testID={`remove-${d.deviceId}`} style={styles.secondaryButton} contentStyle={{ alignItems: "center" }} disabled={busy} onPress={() => setRemoveTarget(d)}>
              <ThemedText>Remove</ThemedText>
            </ScalePressable>
          ) : null}
        </View>
      ))}

      {thisActive ? (
        <ScalePressable testID="devices-link-new" style={styles.button} contentStyle={{ alignItems: "center" }} disabled={busy} onPress={() => router.push("/link-approve" as Href)}>
          <ThemedText style={styles.buttonText}>Link a new device</ThemedText>
        </ScalePressable>
      ) : null}
      {thisActive && otherActive.length > 0 ? (
        <ScalePressable testID="devices-history-receive" style={styles.secondaryButton} contentStyle={{ alignItems: "center" }} disabled={busy || historyRunning} onPress={() => openHistory("receive")}>
          <ThemedText>Get chats from another phone</ThemedText>
        </ScalePressable>
      ) : null}
      {thisActive || state.loaded ? (
        <ScalePressable testID="devices-policy" style={styles.secondaryButton} contentStyle={{ alignItems: "center" }} onPress={() => router.push("/device-policy" as Href)}>
          <ThemedText>{`Device approval rules · ${state.policy.addMode === "cosign" ? "two devices to add" : `${state.policy.pendingWindowHours} h wait`}${state.policy.removeByDevices === "cosign" ? " · two devices to remove" : ""}`}</ThemedText>
        </ScalePressable>
      ) : null}
      {thisActive || state.loaded ? (
        <ScalePressable testID="devices-rotate-usk" style={styles.secondaryButton} contentStyle={{ alignItems: "center" }} disabled={busy} onPress={() => setRotatingUsk(true)}>
          <ThemedText>Rotate account key (USK)</ThemedText>
        </ScalePressable>
      ) : null}
      {busy ? <ActivityIndicator /> : null}

      <Modal visible={removeTarget !== null || rotating || rotatingUsk} transparent animationType="fade" onRequestClose={closeModal}>
        <View style={styles.modalBackdrop}>
          <View style={[styles.modalCard, { backgroundColor: colors.surfaceElevated }]}>
            <ThemedText type="defaultSemiBold">
              {rotating ? "Rotate this phone's key?" : rotatingUsk ? "Rotate account key (USK)?" : `Remove “${removeTarget?.name ?? "this device"}”?`}
            </ThemedText>
            <ThemedText style={styles.sub}>
              {rotating
                ? "Enter your 24 recovery words. This phone gets a new identity key; contacts must accept the new safety number before messages continue."
                : rotatingUsk
                  ? "Enter your 24 recovery words to replace the internal key (USK) that encrypts device names and signs verified-contact links. Your 24-word recovery code itself does not change, and your other devices get the new key automatically (offline ones when they come back online)."
                  : "Enter your 24 recovery words. The device stops receiving messages right away, and your account's signing key is replaced so the removed device's copy stops working. Your other devices get the new key automatically (offline ones when they come back online)."}
            </ThemedText>
            {state.uskStale && !rotating ? (
              <View testID="stale-usk-names-warning" style={styles.notice}>
                <ThemedText type="defaultSemiBold">Device names will be cleared</ThemedText>
                <ThemedText style={styles.sub}>
                  This phone has not synced your latest account key yet, so continuing from here will clear existing device names. You can rename your devices afterward from Devices.
                </ThemedText>
              </View>
            ) : null}
            {!rotating && !rotatingUsk && removeTarget?.state === "ACTIVE" && state.policy.removeByDevices === "cosign" && thisActive ? (
              removalCheck?.ok ? (
                <>
                  <ScalePressable testID="remove-with-devices" style={styles.smallButton} disabled={busy} onPress={() => void onAskTwoDevices()}>
                    <ThemedText style={styles.buttonText}>Remove with another device instead</ThemedText>
                  </ScalePressable>
                  <ThemedText testID="remove-with-devices-usk-note" style={styles.sub}>
                    Two-device removal cuts off messaging and device access immediately. Replacing the account key (USK, which encrypts device names) requires your 24-word recovery code — you can run it anytime from Devices → Rotate account key (USK).
                  </ThemedText>
                </>
              ) : removalCheck && (removalCheck.reason === "NEED_THIRD_DEVICE" || removalCheck.reason === "ENDORSED_OTHERS") ? (
                <View testID="remove-with-devices-blocked" style={[styles.blockedNote, { borderColor: colors.surfaceBorder, backgroundColor: colors.surface }]}>
                  <ThemedText style={styles.sub}>{REMOVAL_BLOCKED_NOTE[removalCheck.reason]}</ThemedText>
                </View>
              ) : null
            ) : null}
            <TextInput testID="remove-recovery-words" style={[styles.input, styles.words]} multiline autoCapitalize="none" autoCorrect={false} placeholder="24 recovery words" value={words} onChangeText={setWords} />
            <TextInput testID="remove-recovery-passphrase" style={styles.input} secureTextEntry autoCapitalize="none" placeholder="Passphrase (only if you set one)" value={passphrase} onChangeText={setPassphrase} />
            {rotating ? (
              <ScalePressable testID="rotate-confirm" style={styles.dangerButton} contentStyle={{ alignItems: "center" }} disabled={busy} onPress={() => void onConfirmRotate()}>
                <ThemedText style={styles.dangerButtonText}>Rotate key</ThemedText>
              </ScalePressable>
            ) : rotatingUsk ? (
              <ScalePressable testID="rotate-usk-confirm" style={styles.button} contentStyle={{ alignItems: "center" }} disabled={busy} onPress={() => void onConfirmRotateUsk()}>
                <ThemedText style={styles.buttonText}>Rotate account key (USK)</ThemedText>
              </ScalePressable>
            ) : (
              <ScalePressable testID="remove-confirm" style={styles.dangerButton} contentStyle={{ alignItems: "center" }} disabled={busy} onPress={() => void onConfirmRemove()}>
                <ThemedText style={styles.dangerButtonText}>Remove device</ThemedText>
              </ScalePressable>
            )}
            <ScalePressable style={styles.secondaryButton} contentStyle={{ alignItems: "center" }} disabled={busy} onPress={closeModal}>
              <ThemedText>Cancel</ThemedText>
            </ScalePressable>
          </View>
        </View>
      </Modal>

      <Modal visible={renameTarget !== null} transparent animationType="fade" onRequestClose={closeRenameModal}>
        <View style={styles.modalBackdrop} testID="rename-device-modal">
          <View style={[styles.modalCard, { backgroundColor: colors.surfaceElevated }]}>
            <ThemedText type="defaultSemiBold">Rename device</ThemedText>
            <ThemedText style={styles.sub}>
              This name is encrypted with your account key so the server cannot read it.
            </ThemedText>
            <TextInput
              testID="rename-device-input"
              style={styles.input}
              autoCapitalize="words"
              placeholder="Device name"
              value={renameValue}
              onChangeText={setRenameValue}
            />
            <ScalePressable testID="rename-device-confirm" style={styles.button} contentStyle={{ alignItems: "center" }} disabled={busy} onPress={() => void onConfirmRename()}>
              <ThemedText style={styles.buttonText}>Save name</ThemedText>
            </ScalePressable>
            <ScalePressable style={styles.secondaryButton} contentStyle={{ alignItems: "center" }} disabled={busy} onPress={closeRenameModal}>
              <ThemedText>Cancel</ThemedText>
            </ScalePressable>
          </View>
        </View>
      </Modal>
    </ScrollView>
  );
}

const createStyles = (colors: AppColorScheme) => StyleSheet.create({
  container: { padding: 20, gap: 12 },
  sub: { opacity: 0.75 },
  blockedNote: { borderWidth: 1, borderRadius: 10, padding: 10 },
  error: { color: colors.error },
  notice: { borderWidth: 1, borderColor: colors.warning, borderRadius: 12, padding: 12, gap: 6 },
  row: { flexDirection: "row", alignItems: "center", gap: 8, borderWidth: 1, borderColor: colors.surfaceBorder, borderRadius: 12, padding: 12 },
  rowText: { flex: 1, gap: 2 },
  badge: { alignSelf: "flex-start", borderWidth: 1, borderColor: colors.warning, borderRadius: 6, paddingVertical: 2, paddingHorizontal: 6 },
  badgeText: { color: colors.warning, fontSize: 12, fontWeight: "600" },
  button: { backgroundColor: colors.tint, padding: 14, borderRadius: 10, alignItems: "center" },
  smallButton: { backgroundColor: colors.tint, paddingVertical: 8, paddingHorizontal: 14, borderRadius: 8, alignSelf: "flex-start" },
  dangerButton: { backgroundColor: colors.error, paddingVertical: 8, paddingHorizontal: 12, borderRadius: 8, alignItems: "center" },
  secondaryButton: { paddingVertical: 8, paddingHorizontal: 12, borderRadius: 8, borderWidth: 1, borderColor: colors.surfaceBorder, alignItems: "center" },
  buttonText: { color: colors.onTint, fontWeight: "600" },
  dangerButtonText: { color: colors.onError, fontWeight: "600" },
  input: { borderWidth: 1, borderColor: colors.inputBorder, borderRadius: 10, padding: 12, fontSize: 16 },
  words: { minHeight: 90, textAlignVertical: "top" },
  modalBackdrop: { flex: 1, backgroundColor: colors.overlay, justifyContent: "center", padding: 20 },
  modalCard: { borderRadius: 16, padding: 18, gap: 10 },
});
