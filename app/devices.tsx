/**
 * Your devices (Phase 1 step 8): every device on the account with its state; PENDING devices show
 * when they become active and can be cancelled (veto) from any active device; co-sign requests
 * from another of your devices are reviewed here; any other device can be removed with the
 * recovery code — or, when the account's approval rules allow it, by two other devices (one asks,
 * the other approves here). "Device approval rules" opens the policy screen (round 9). This phone's Signal identity key can be rotated with the recovery code (step 10):
 * contacts see "device key rotated by owner" and resume after accepting the new safety number.
 */
import { useKeyboardPrivacyProps } from "@/lib/ui/keyboard-privacy-props";
import type { AppColorScheme } from "@/constants/theme";
import { type Href, useLocalSearchParams, useRouter } from "expo-router";
import React, { useEffect, useState, useMemo } from "react";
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
import { friendlyErrorMessage } from "@/lib/ui/friendly-error";

import { t, tPlural } from "@/lib/i18n";
const TICK_MS = 30_000;

/** P2-12: why "Remove with another device instead" is not offered, shown inside the remove dialog. */
export const REMOVAL_BLOCKED_NOTE = {
  NEED_THIRD_DEVICE: t("devices.needThird"),
  ENDORSED_OTHERS: t("devices.endorsedOthers"),
} as const;
const HISTORY_RUNNING: HistoryPhase[] = ["waiting", "sending", "receiving", "finishing", "paused"];

export default function DevicesScreen() {
  const router = useRouter();
  const services = useAppServices();
  const svc = services.deviceLinkService;
  const colors = useColors();
  const keyboardPrivacy = useKeyboardPrivacyProps();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const state = useStore(svc.store);
  const removalSvc = services.removalCosignService;
  const removalRequests = useStore(removalSvc.store, (s) => s.incoming);
  const [now, setNow] = useState(() => Date.now());
  const [busy, setBusy] = useState(false);
  const [removeTarget, setRemoveTarget] = useState<OwnDeviceView | null>(null);
  const [rotatingState, setRotating] = useState(false);
  const [rotatingUskState, setRotatingUsk] = useState(false);
  // Plain-language UI (B): the key-replacement actions moved to Settings → Advanced, which opens
  // this screen with ?advancedAction=rotate-usk or rotate-key to show the same confirmation.
  const { advancedAction } = useLocalSearchParams<{ advancedAction?: string }>();
  // Derived during render (no effect): the dialog opened from Advanced stays open until it is closed.
  const [advancedDismissed, setAdvancedDismissed] = useState(false);
  const advancedUsk = advancedAction === "rotate-usk" && !advancedDismissed;
  const advancedKey =
    advancedAction === "rotate-key" && !advancedDismissed && state.loaded && state.thisDevice?.state === "ACTIVE";
  const rotating = rotatingState || advancedKey;
  const rotatingUsk = rotatingUskState || advancedUsk;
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
      Alert.alert(failTitle, friendlyErrorMessage(e, "Try again.", "devices"));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const onVeto = (d: OwnDeviceView) =>
    Alert.alert(t("devices.cancelDeviceTitle"), t("devices.cancelDeviceBody", { name: d.name ?? t("common.unnamedDevice") }), [
      { text: t("common.keep"), style: "cancel" },
      {
        text: t("devices.cancelDevice"),
        style: "destructive",
        onPress: () =>
          void run(async () => {
            const deps = await approverDepsFromServices(services);
            await vetoDevice({ ...deps, submit: services.accountsApi }, d.deviceId);
          }, t("devices.cancelFailed")),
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
        Alert.alert(t("devices.dontApproveTitle"), friendlyErrorMessage(e, t("devices.requestInvalid"), "devices"));
        return;
      } finally {
        setBusy(false);
      }
      Alert.alert(t("devices.approveNowTitle"), t("devices.approveNowBody"), [
        { text: t("history.notNow"), style: "cancel" },
        {
          text: t("common.approve"),
          onPress: () => void run(async () => cosignLink(await approverDepsFromServices(services), check), t("devices.approveFailed")),
        },
      ]);
    })();

  const onConfirmRemove = async () => {
    if (!removeTarget) return;
    let entropy: Uint8Array;
    try {
      entropy = parseRecoveryPhrase(words);
    } catch (e) {
      Alert.alert(t("recovery.alertTitle"), friendlyErrorMessage(e, t("recovery.checkWords"), "devices"));
      return;
    }
    const ok = await run(async () => {
      try {
        await revokeDeviceFromServices(services, removeTarget.deviceId, { entropy, passphrase });
        await services.profilePhotoService?.onOwnDeviceRemoved?.(removeTarget.deviceId).catch(() => undefined);
      } finally {
        entropy.fill(0);
      }
    }, t("devices.removeFailed"));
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
      Alert.alert(t("devices.waitingOtherTitle"), tPlural(asked, { one: "devices.askedOther.one", other: "devices.askedOther.other" }));
    }, t("devices.askFailed"));
    if (ok) closeModal();
  };

  const onReviewRemoval = (r: { requestId: string; targetDeviceId: string }) => {
    const target = state.devices.find((x) => x.deviceId === r.targetDeviceId);
    Alert.alert(
      t("devices.removeTitle", { name: target?.name ?? t("common.aDevice") }),
      t("devices.approveRemovalBody"),
      [
        { text: t("history.notNow"), style: "cancel", onPress: () => removalSvc.dismiss(r.requestId) },
        { text: t("devices.approveRemoval"), style: "destructive", onPress: () => void run(() => removalSvc.approve(r.requestId), t("devices.removeFailed")) },
      ],
    );
  };

  const closeModal = () => {
    setRemoveTarget(null);
    setRotating(false);
    setRotatingUsk(false);
    setAdvancedDismissed(true);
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
      Alert.alert(t("devices.namePlaceholder"), t("devices.enterName"));
      return;
    }
    const ok = await run(async () => {
      await renameDeviceFromServices(services, renameTarget.deviceId, trimmed);
    }, t("devices.renameFailed"));
    if (ok) closeRenameModal();
  };

  const onConfirmRotateUsk = async () => {
    let entropy: Uint8Array;
    try {
      entropy = parseRecoveryPhrase(words);
    } catch (e) {
      Alert.alert(t("recovery.alertTitle"), friendlyErrorMessage(e, t("recovery.checkWords"), "devices"));
      return;
    }
    const ok = await run(async () => {
      try {
        await rotateUskFromServices(services, { entropy, passphrase });
      } finally {
        entropy.fill(0);
      }
    }, t("devices.replaceAccountFailed"));
    if (ok) {
      closeModal();
      Alert.alert(
        t("devices.accountReplacedTitle"),
        t("devices.accountReplacedBody"),
      );
    }
  };

  const onConfirmRotate = async () => {
    let entropy: Uint8Array;
    try {
      entropy = parseRecoveryPhrase(words);
    } catch (e) {
      Alert.alert(t("recovery.alertTitle"), friendlyErrorMessage(e, t("recovery.checkWords"), "devices"));
      return;
    }
    const ok = await run(async () => {
      try {
        await rotateIdentityKeyWithServices(services, { entropy, passphrase });
      } finally {
        entropy.fill(0);
      }
    }, t("devices.replaceSecurityFailed"));
    if (ok) {
      closeModal();
      Alert.alert(
        t("devices.securityReplacedTitle"),
        t("devices.securityReplacedBody"),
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
    Alert.alert(t("history.stopTitle"), t("history.stopBody"), [
      { text: t("common.keepGoing"), style: "cancel" },
      { text: t("common.stop"), style: "destructive", onPress: () => void services.historyTransfer.cancel() },
    ]);

  return (
    <ScrollView contentContainerStyle={styles.container} refreshControl={<RefreshControl refreshing={!state.loaded} onRefresh={() => void svc.refresh()} />}>
      {state.error ? <ThemedText style={styles.error}>{state.error}</ThemedText> : null}
      {state.thisDevice?.state === "PENDING" && state.thisDevice.activatesAt ? (
        <View style={styles.notice} testID="devices-this-pending">
          <ThemedText type="defaultSemiBold">{t("devices.pendingTitle")}</ThemedText>
          <ThemedText style={styles.sub}>{t("devices.pendingBody", { date: formatActivation(state.thisDevice.activatesAt), countdown: formatCountdown(state.thisDevice.activatesAt, now) })}</ThemedText>
        </View>
      ) : null}

      {historyRunning ? (
        <View style={styles.notice} testID="devices-history-banner">
          <ThemedText type="defaultSemiBold">{history.phase === "paused" ? t("devices.copyPaused") : history.role === "source" ? t("devices.copyingTo") : t("devices.copyingFrom")}</ThemedText>
          {history.phase === "paused" ? (
            <>
              <ScalePressable testID="devices-history-resume" style={styles.smallButton} onPress={() => void services.historyTransfer.resume()}>
                <ThemedText style={styles.buttonText}>{t("register.continue")}</ThemedText>
              </ScalePressable>
              <ScalePressable testID="devices-history-cancel" style={styles.secondaryButton} contentStyle={{ alignItems: "center" }} onPress={onCancelHistory}>
                <ThemedText>{t("common.stop")}</ThemedText>
              </ScalePressable>
            </>
          ) : (
            <ScalePressable testID="devices-history-open" style={styles.smallButton} onPress={() => openHistory(history.role === "source" ? "send" : "receive")}>
              <ThemedText style={styles.buttonText}>{t("devices.showProgress")}</ThemedText>
            </ScalePressable>
          )}
        </View>
      ) : null}

      {removalRequests.map((r, i) => (
        <View key={r.requestId} style={styles.notice} testID={`removal-request-${i}`}>
          <ThemedText type="defaultSemiBold">{t("devices.removalRequested")}</ThemedText>
          <ScalePressable testID={`removal-review-${i}`} style={styles.smallButton} disabled={busy} onPress={() => onReviewRemoval(r)}>
            <ThemedText style={styles.buttonText}>{t("common.review")}</ThemedText>
          </ScalePressable>
        </View>
      ))}

      {state.cosignRequests.map((r, i) => (
        <View key={r.linkId} style={styles.notice} testID={`cosign-request-${i}`}>
          <ThemedText type="defaultSemiBold">{t("devices.waitingApproval")}</ThemedText>
          <ScalePressable style={styles.smallButton} disabled={busy} onPress={() => onReviewCosign(i)}>
            <ThemedText style={styles.buttonText}>{t("common.review")}</ThemedText>
          </ScalePressable>
        </View>
      ))}

      {outdatedCount > 0 ? (
        <View style={styles.notice} testID="devices-outdated-notice">
          <ThemedText type="defaultSemiBold">{outdatedCount === 1 ? t("devices.needsUpdateOne") : t("devices.needsUpdateMany", { count: outdatedCount })}</ThemedText>
          <ThemedText style={styles.sub}>{t("devices.updateBody", { version: CLIENT_VERSION })}</ThemedText>
        </View>
      ) : null}

      {state.devices.map((d) => (
        <View key={d.deviceId} style={styles.row} testID={`device-row-${d.deviceId}`}>
          <View style={styles.rowText}>
            <ThemedText type="defaultSemiBold">{`${d.name ?? (state.hasUsk ? t("common.unnamedDevice") : state.uskStale ? t("devices.nameAfterSync") : t("devices.nameWhenActive"))}${d.isThisDevice ? " " + t("devices.thisPhone") : ""}`}</ThemedText>
            <ThemedText style={styles.sub}>
              {d.state === "PENDING" && d.activatesAt ? t("devices.waitingActiveIn", { countdown: formatCountdown(d.activatesAt, now) }) : t("devices.active")}
            </ThemedText>
            {d.appVersion ? (
              <ThemedText style={styles.sub} testID={`device-version-${d.deviceId}`}>{`v${d.appVersion}`}</ThemedText>
            ) : null}
            {isOutdated(d) ? (
              <View style={styles.badge} testID={`device-outdated-${d.deviceId}`}>
                <ThemedText style={styles.badgeText}>{t("devices.updateNeeded")}</ThemedText>
              </View>
            ) : null}
          </View>
          {thisActive && state.hasUsk ? (
            <ScalePressable testID={`rename-${d.deviceId}`} style={styles.secondaryButton} contentStyle={{ alignItems: "center" }} disabled={busy} onPress={() => openRenameModal(d)}>
              <ThemedText>{t("common.rename")}</ThemedText>
            </ScalePressable>
          ) : null}
          {!d.isThisDevice && thisActive && d.state === "PENDING" ? (
            <ScalePressable testID={`veto-${d.deviceId}`} style={styles.dangerButton} contentStyle={{ alignItems: "center" }} disabled={busy} onPress={() => onVeto(d)}>
              <ThemedText style={styles.dangerButtonText}>{t("mesh.cancel")}</ThemedText>
            </ScalePressable>
          ) : null}
          {!d.isThisDevice && thisActive && d.state === "ACTIVE" ? (
            <ScalePressable testID={`history-send-${d.deviceId}`} style={styles.secondaryButton} contentStyle={{ alignItems: "center" }} disabled={busy || historyRunning} onPress={() => openHistory("send", d.deviceId)}>
              <ThemedText>{t("devices.sendChats")}</ThemedText>
            </ScalePressable>
          ) : null}
          {!d.isThisDevice ? (
            <ScalePressable testID={`remove-${d.deviceId}`} style={styles.secondaryButton} contentStyle={{ alignItems: "center" }} disabled={busy} onPress={() => setRemoveTarget(d)}>
              <ThemedText>{t("groupInfo.remove")}</ThemedText>
            </ScalePressable>
          ) : null}
        </View>
      ))}

      {thisActive ? (
        <ScalePressable testID="devices-link-new" style={styles.button} contentStyle={{ alignItems: "center" }} disabled={busy} onPress={() => router.push("/link-approve" as Href)}>
          <ThemedText style={styles.buttonText}>{t("nav.linkNewDevice")}</ThemedText>
        </ScalePressable>
      ) : null}
      {thisActive && otherActive.length > 0 ? (
        <ScalePressable testID="devices-history-receive" style={styles.secondaryButton} contentStyle={{ alignItems: "center" }} disabled={busy || historyRunning} onPress={() => openHistory("receive")}>
          <ThemedText>{t("devices.getChats")}</ThemedText>
        </ScalePressable>
      ) : null}
      {busy ? <ActivityIndicator /> : null}

      <Modal visible={removeTarget !== null || rotating || rotatingUsk} transparent animationType="fade" onRequestClose={closeModal}>
        <View style={styles.modalBackdrop}>
          <View style={[styles.modalCard, { backgroundColor: colors.surfaceElevated }]}>
            <ThemedText type="defaultSemiBold">
              {rotating ? t("devices.replaceSecurityTitle") : rotatingUsk ? t("devices.replaceAccountTitle") : t("devices.removeTitle", { name: removeTarget?.name ?? t("common.thisDevice") })}
            </ThemedText>
            <ThemedText style={styles.sub}>
              {rotating
                ? t("devices.replaceSecurityBody")
                : rotatingUsk
                  ? t("devices.replaceAccountBody")
                  : t("devices.removeBody")}
            </ThemedText>
            {state.uskStale && !rotating ? (
              <View testID="stale-usk-names-warning" style={styles.notice}>
                <ThemedText type="defaultSemiBold">{t("devices.namesClearedTitle")}</ThemedText>
                <ThemedText style={styles.sub}>
                  {t("devices.namesClearedBody")}
                </ThemedText>
              </View>
            ) : null}
            {!rotating && !rotatingUsk && removeTarget?.state === "ACTIVE" && state.policy.removeByDevices === "cosign" && thisActive ? (
              removalCheck?.ok ? (
                <>
                  <ScalePressable testID="remove-with-devices" style={styles.smallButton} disabled={busy} onPress={() => void onAskTwoDevices()}>
                    <ThemedText style={styles.buttonText}>{t("devices.removeWithOther")}</ThemedText>
                  </ScalePressable>
                  <ThemedText testID="remove-with-devices-usk-note" style={styles.sub}>
                    {t("devices.twoDeviceNote")}
                  </ThemedText>
                </>
              ) : removalCheck && (removalCheck.reason === "NEED_THIRD_DEVICE" || removalCheck.reason === "ENDORSED_OTHERS") ? (
                <View testID="remove-with-devices-blocked" style={[styles.blockedNote, { borderColor: colors.surfaceBorder, backgroundColor: colors.surface }]}>
                  <ThemedText style={styles.sub}>{REMOVAL_BLOCKED_NOTE[removalCheck.reason]}</ThemedText>
                </View>
              ) : null
            ) : null}
            <TextInput testID="remove-recovery-words" style={[styles.input, styles.words]} multiline autoCapitalize="none" autoCorrect={false} placeholder={t("common.recoveryWordsPlaceholder")} value={words} onChangeText={setWords} />
            <TextInput testID="remove-recovery-passphrase" style={styles.input} secureTextEntry autoCapitalize="none" placeholder={t("common.extraRecoveryPasswordPlaceholder")} value={passphrase} onChangeText={setPassphrase} />
            {rotating ? (
              <ScalePressable testID="rotate-confirm" style={styles.dangerButton} contentStyle={{ alignItems: "center" }} disabled={busy} onPress={() => void onConfirmRotate()}>
                <ThemedText style={styles.dangerButtonText}>{t("advanced.replaceSecurityKey")}</ThemedText>
              </ScalePressable>
            ) : rotatingUsk ? (
              <ScalePressable testID="rotate-usk-confirm" style={styles.button} contentStyle={{ alignItems: "center" }} disabled={busy} onPress={() => void onConfirmRotateUsk()}>
                <ThemedText style={styles.buttonText}>{t("advanced.replaceAccountKey")}</ThemedText>
              </ScalePressable>
            ) : (
              <ScalePressable testID="remove-confirm" style={styles.dangerButton} contentStyle={{ alignItems: "center" }} disabled={busy} onPress={() => void onConfirmRemove()}>
                <ThemedText style={styles.dangerButtonText}>{t("devices.removeButton")}</ThemedText>
              </ScalePressable>
            )}
            <ScalePressable style={styles.secondaryButton} contentStyle={{ alignItems: "center" }} disabled={busy} onPress={closeModal}>
              <ThemedText>{t("mesh.cancel")}</ThemedText>
            </ScalePressable>
          </View>
        </View>
      </Modal>

      <Modal visible={renameTarget !== null} transparent animationType="fade" onRequestClose={closeRenameModal}>
        <View style={styles.modalBackdrop} testID="rename-device-modal">
          <View style={[styles.modalCard, { backgroundColor: colors.surfaceElevated }]}>
            <ThemedText type="defaultSemiBold">{t("devices.renameTitle")}</ThemedText>
            <ThemedText style={styles.sub}>
              {t("devices.renameBody")}
            </ThemedText>
            <TextInput
              {...keyboardPrivacy}
              testID="rename-device-input"
              style={styles.input}
              autoCapitalize="words"
              placeholder={t("devices.namePlaceholder")}
              value={renameValue}
              onChangeText={setRenameValue}
            />
            <ScalePressable testID="rename-device-confirm" style={styles.button} contentStyle={{ alignItems: "center" }} disabled={busy} onPress={() => void onConfirmRename()}>
              <ThemedText style={styles.buttonText}>{t("serverDetail.saveName")}</ThemedText>
            </ScalePressable>
            <ScalePressable style={styles.secondaryButton} contentStyle={{ alignItems: "center" }} disabled={busy} onPress={closeRenameModal}>
              <ThemedText>{t("mesh.cancel")}</ThemedText>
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
