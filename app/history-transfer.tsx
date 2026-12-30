/**
 * Phase 3 round 1b — copy the whole chat history to another phone of this account.
 *
 *   mode=receive (the NEW phone): shows a one-time QR code (valid 10 minutes, used once, wiped
 *     after use or when this screen closes), then the progress while chats arrive.
 *   mode=send (the OLD phone): scan that QR (or paste its text), choose which media to include,
 *     confirm with the app PIN, then the progress while chats are sent.
 *
 * Both start from the Devices screen and need both phones to be ACTIVE devices of the account.
 * Everything travels end-to-end encrypted through the server; only the two phones can read it.
 */
import type { AppColorScheme } from "@/constants/theme";
import { useColors } from "@/stores/theme-store";
import { activateKeepAwakeAsync, deactivateKeepAwake } from "expo-keep-awake";
import { CameraView, useCameraPermissions } from "expo-camera";
import { useLocalSearchParams, useRouter, useFocusEffect, useNavigation, usePreventRemove } from "expo-router";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Alert, Modal, ScrollView, StyleSheet, View } from "react-native";
import QRCode from "react-native-qrcode-svg";
import { useStore } from "zustand";

import { ThemedText } from "@/components/themed-text";
import { TextInput } from "@/components/ui/activity-text-input";
import { ScalePressable } from "@/components/ui/scale-pressable";
import type { MediaMode } from "@/lib/history/history-protocol";
import type { HistoryUiState } from "@/lib/history/history-transfer-service";
import { useAppServices } from "@/lib/services/app-services-context";
import { HistoryKeepAwake, isTransferRunning, shouldKeepAwake } from "@/lib/history/keep-awake";
import { appLockStore } from "@/lib/session/app-lock-store";
import { friendlyErrorMessage } from "@/lib/ui/friendly-error";

import { t } from "@/lib/i18n";
const MEDIA_CHOICES: { mode: MediaMode; title: string; detail: string }[] = [
  { mode: "all", title: t("backupCreate.mediaAll"), detail: t("history.allMediaDetail") },
  { mode: "recent", title: t("backupCreate.media30"), detail: t("history.media30Detail") },
  { mode: "previews", title: t("history.previews"), detail: t("history.previewsDetail") },
];

export function formatBytes(n: number): string {
  if (n < 1024 * 1024) return t("units.kb", { n: Math.max(1, Math.round(n / 1024)) });
  if (n < 1024 * 1024 * 1024) return t("units.mb", { n: (n / (1024 * 1024)).toFixed(1) });
  return t("units.gb", { n: (n / (1024 * 1024 * 1024)).toFixed(2) });
}

export function progressText(s: Pick<HistoryUiState, "messages" | "bytes" | "estimateBytes" | "role">): string {
  const verb = s.role === "source" ? t("history.sent") : t("history.received");
  const est = s.estimateBytes > 0 ? " " + t("history.ofAbout", { size: formatBytes(s.estimateBytes) }) : "";
  return t("history.progress", { verb: verb, messages: s.messages, bytes: formatBytes(s.bytes), estimate: est });
}

export default function HistoryTransferScreen() {
  const colors = useColors();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const router = useRouter();
  const params = useLocalSearchParams<{ mode?: string; device?: string }>();
  const services = useAppServices();
  const svc = services.historyTransfer;
  const ui = useStore(svc.ui);
  const devices = useStore(services.deviceLinkService.store, (s) => s.devices);
  const mode: "receive" | "send" = params.mode === "send" ? "send" : "receive";
  const deviceName = (id: string | null | undefined) => devices.find((d) => d.deviceId === id)?.name ?? t("common.yourOtherPhone");

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [scannedDevice, setScannedDevice] = useState<string | null>(null);
  const [manual, setManual] = useState("");
  const [pin, setPin] = useState("");
  const [media, setMedia] = useState<MediaMode>("all");
  const [now, setNow] = useState(() => Date.now());
  const [permission, requestPermission] = useCameraPermissions();
  const handling = useRef(false);
  const scannedRef = useRef(false);
  const navigation = useNavigation();
  const keepAwake = useMemo(() => new HistoryKeepAwake({ activateKeepAwakeAsync, deactivateKeepAwake }), []);
  const [focused, setFocused] = useState(false);
  useFocusEffect(
    useCallback(() => {
      setFocused(true);
      return () => setFocused(false);
    }, []),
  );
  // Keep the screen on only while the transfer runs and this screen is focused.
  const awake = shouldKeepAwake(ui.phase, focused);
  useEffect(() => {
    void keepAwake.set(awake);
  }, [awake, keepAwake]);
  useEffect(() => () => void keepAwake.set(false), [keepAwake]);

  // Leaving while a transfer runs needs the app PIN (same check, lockout and duress rules as unlock).
  const [leaveAsk, setLeaveAsk] = useState(false);
  const [leavePin, setLeavePin] = useState("");
  const [leaveError, setLeaveError] = useState<string | null>(null);
  const [leaveBusy, setLeaveBusy] = useState(false);
  const pendingAction = useRef<Parameters<typeof navigation.dispatch>[0] | null>(null);
  const [allowLeave, setAllowLeave] = useState(false);
  const guardLeave = isTransferRunning(ui.phase) && !allowLeave;
  usePreventRemove(guardLeave, ({ data }) => {
    // The app lock replaces this screen: locking must never be held up by a PIN prompt.
    if (!appLockStore.isUnlocked) {
      navigation.dispatch(data.action);
      return;
    }
    pendingAction.current = data.action;
    setLeavePin("");
    setLeaveError(null);
    setLeaveAsk(true);
  });

  useEffect(() => {
    if (!allowLeave) return;
    const action = pendingAction.current;
    pendingAction.current = null;
    if (action) navigation.dispatch(action);
    else router.back();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [allowLeave]);

  const confirmLeave = async () => {
    setLeaveBusy(true);
    try {
      try {
        await services.kekManager.confirmPin(leavePin);
      } catch (e) {
        // A legacy fingerprint-only install has no PIN to ask for.
        if (!(e instanceof Error && /PIN_REQUIRED/.test(e.message))) throw e;
      }
      setLeaveAsk(false);
      setLeavePin("");
      // Let the guard drop first, then leave (see the effect below).
      setAllowLeave(true);
    } catch {
      setLeaveError(t("history.wrongPin"));
      setLeavePin("");
    } finally {
      setLeaveBusy(false);
    }
  };

  const active = ui.phase !== "idle";

  // Receiving phone: show a fresh QR when nothing is running.
  useEffect(() => {
    if (mode !== "receive" || ui.phase !== "idle") return;
    let gone = false;
    void (async () => {
      await Promise.resolve();
      if (gone) return;
      setBusy(true);
      try {
        await svc.startReceive();
      } catch (e: unknown) {
        if (!gone) setError(friendlyErrorMessage(e, t("history.startFailed"), "history-transfer"));
      } finally {
        if (!gone) setBusy(false);
      }
    })();
    return () => {
      gone = true;
    };
    // Only on open: a finished transfer is dismissed explicitly.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, svc]);

  // Leaving the screen wipes an unused QR (receiver) or an unconfirmed scan (sender).
  useEffect(
    () => () => {
      if (svc.ui.getState().phase === "showing_qr") svc.stopReceive();
      if (scannedRef.current) svc.discardScan();
    },
    [svc],
  );

  useEffect(() => {
    if (ui.phase !== "showing_qr") return;
    const h = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(h);
  }, [ui.phase]);

  const onCode = useCallback(
    async (text: string) => {
      if (handling.current) return;
      handling.current = true;
      setBusy(true);
      try {
        const r = await svc.inspectQr(text.trim());
        if (params.device && r.deviceId !== params.device) {
          svc.discardScan();
          throw new Error(t("history.differentDevice", { name: deviceName(params.device) }));
        }
        scannedRef.current = true;
        setScannedDevice(r.deviceId);
        setError(null);
      } catch (e) {
        Alert.alert(t("history.cantUseTitle"), friendlyErrorMessage(e, t("history.invalidCode"), "history-transfer"));
      } finally {
        setBusy(false);
        handling.current = false;
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [svc, params.device, devices],
  );

  const onSend = async () => {
    setBusy(true);
    try {
      await svc.approveSend({ pin, mediaMode: media });
      scannedRef.current = false;
      setPin("");
    } catch (e) {
      const msg = friendlyErrorMessage(e, "Try again.", "history-transfer");
      Alert.alert(t("history.couldNotStart"), /AUTH_FAILED|PIN|wrong/i.test(msg) ? t("history.wrongPin") : msg);
      setPin("");
    } finally {
      setBusy(false);
    }
  };

  const onCancel = () =>
    Alert.alert(t("history.stopTitle"), t("history.stopBody"), [
      { text: t("common.keepGoing"), style: "cancel" },
      { text: t("common.stop"), style: "destructive", onPress: () => void svc.cancel() },
    ]);

  const close = () => {
    svc.dismiss();
    router.back();
  };

  // ---------------- progress / result (both phones) ----------------
  if (active && ui.phase !== "showing_qr") {
    const peer = deviceName(ui.peerDeviceId);
    return (
      <ScrollView contentContainerStyle={styles.container} testID="history-progress">
        {ui.phase === "waiting" ? (
          <>
            <ThemedText type="subtitle">{t("history.waitingFor", { peer: peer })}</ThemedText>
            <ThemedText style={styles.sub}>{t("history.keepOpenBoth")}</ThemedText>
            <ActivityIndicator />
          </>
        ) : null}
        {ui.phase === "sending" || ui.phase === "receiving" || ui.phase === "finishing" ? (
          <>
            <ThemedText type="subtitle">{ui.role === "source" ? t("history.copyingTo", { peer: peer }) : t("history.copyingFrom", { peer: peer })}</ThemedText>
            <ThemedText testID="history-progress-text">{progressText(ui)}</ThemedText>
            <ActivityIndicator />
            <ThemedText style={styles.sub}>{t("history.copyingBody")}</ThemedText>
          </>
        ) : null}
        {ui.phase === "paused" ? (
          <View style={styles.notice} testID="history-paused">
            <ThemedText type="defaultSemiBold">{t("history.paused")}</ThemedText>
            <ThemedText style={styles.sub}>{ui.error ?? t("history.stoppedAnswering")} {progressText(ui)}</ThemedText>
            <ScalePressable testID="history-resume" style={styles.button} contentStyle={{ alignItems: "center" }} onPress={() => void svc.resume()}>
              <ThemedText style={styles.buttonText}>{t("register.continue")}</ThemedText>
            </ScalePressable>
          </View>
        ) : null}
        {ui.phase === "done" ? (
          <>
            <ThemedText type="subtitle" testID="history-done">{t("history.allCopied")}</ThemedText>
            <ThemedText>{progressText(ui)}</ThemedText>
            <ScalePressable testID="history-close" style={styles.button} contentStyle={{ alignItems: "center" }} onPress={close}>
              <ThemedText style={styles.buttonText}>{t("common.done")}</ThemedText>
            </ScalePressable>
          </>
        ) : null}
        {ui.phase === "failed" || ui.phase === "cancelled" ? (
          <>
            <ThemedText type="subtitle" testID="history-ended">{ui.phase === "failed" ? t("history.failed") : t("history.stopped")}</ThemedText>
            {ui.error ? <ThemedText style={styles.error}>{ui.error}</ThemedText> : null}
            <ThemedText style={styles.sub}>{t("history.nothingHalf")}</ThemedText>
            <ScalePressable testID="history-close" style={styles.button} contentStyle={{ alignItems: "center" }} onPress={close}>
              <ThemedText style={styles.buttonText}>{t("common.close")}</ThemedText>
            </ScalePressable>
          </>
        ) : null}
        <Modal visible={leaveAsk} transparent animationType="fade" onRequestClose={() => setLeaveAsk(false)}>
          <View style={styles.modalBg}>
            <View style={styles.modalCard} testID="history-leave-dialog">
              <ThemedText type="defaultSemiBold">{t("history.enterPinToLeave")}</ThemedText>
              <ThemedText style={styles.sub}>{t("history.leaveBody")}</ThemedText>
              <TextInput testID="history-leave-pin" style={styles.input} placeholder={t("common.pinPlaceholder")} secureTextEntry keyboardType="number-pad" autoComplete="off" value={leavePin} onChangeText={setLeavePin} />
              {leaveError ? <ThemedText style={styles.error} testID="history-leave-error">{leaveError}</ThemedText> : null}
              <ScalePressable testID="history-leave-confirm" style={styles.button} contentStyle={{ alignItems: "center" }} disabled={leaveBusy || leavePin.length < 4} onPress={() => void confirmLeave()}>
                {leaveBusy ? <ActivityIndicator color={colors.onTint} /> : <ThemedText style={styles.buttonText}>{t("groupInvite.leave")}</ThemedText>}
              </ScalePressable>
              <ScalePressable
                testID="history-leave-stay"
                style={styles.secondary}
                contentStyle={{ alignItems: "center" }}
                disabled={leaveBusy}
                onPress={() => {
                  pendingAction.current = null;
                  setLeaveAsk(false);
                  setLeavePin("");
                }}
              >
                <ThemedText>{t("common.stay")}</ThemedText>
              </ScalePressable>
            </View>
          </View>
        </Modal>
        {ui.phase === "waiting" || ui.phase === "sending" || ui.phase === "receiving" || ui.phase === "paused" ? (
          <ScalePressable testID="history-cancel" style={styles.secondary} contentStyle={{ alignItems: "center" }} onPress={onCancel}>
            <ThemedText style={styles.danger}>{t("common.stop")}</ThemedText>
          </ScalePressable>
        ) : null}
      </ScrollView>
    );
  }

  // ---------------- new phone: show the QR ----------------
  if (mode === "receive") {
    const left = ui.qrExpiresAt ? Math.max(0, Math.ceil((ui.qrExpiresAt - now) / 1000)) : 0;
    return (
      <ScrollView contentContainerStyle={styles.container}>
        <ThemedText type="subtitle">{t("history.getTitle")}</ThemedText>
        <ThemedText style={styles.sub}>
          {t("history.getBody")}
        </ThemedText>
        {error ? <ThemedText style={styles.error} testID="history-error">{error}</ThemedText> : null}
        {ui.error ? <ThemedText style={styles.error} testID="history-error">{ui.error}</ThemedText> : null}
        {ui.qrText && left > 0 ? (
          <>
            <View style={styles.qr} testID="history-qr">
              <QRCode value={ui.qrText} size={240} />
            </View>
            <ThemedText style={styles.sub} testID="history-qr-expiry">{t("historyTransfer.qrExpiry", { minutes: Math.floor(left / 60), seconds: String(left % 60).padStart(2, "0") })}</ThemedText>
          </>
        ) : busy ? (
          <ActivityIndicator />
        ) : null}
        {ui.qrText && left === 0 ? (
          <ScalePressable
            testID="history-new-qr"
            style={styles.button}
            contentStyle={{ alignItems: "center" }}
            onPress={() => {
              svc.stopReceive();
              void svc.startReceive().catch((e: unknown) => setError(friendlyErrorMessage(e, t("history.startFailed"), "history-transfer")));
            }}
          >
            <ThemedText style={styles.buttonText}>{t("history.showNewCode")}</ThemedText>
          </ScalePressable>
        ) : null}
        <ScalePressable
          testID="history-close"
          style={styles.secondary}
          contentStyle={{ alignItems: "center" }}
          onPress={() => {
            svc.stopReceive();
            router.back();
          }}
        >
          <ThemedText>{t("history.notNow")}</ThemedText>
        </ScalePressable>
      </ScrollView>
    );
  }

  // ---------------- old phone: scan, then confirm ----------------
  if (!scannedDevice) {
    return (
      <ScrollView contentContainerStyle={styles.container}>
        <ThemedText type="subtitle">{t("history.scanOn", { device: deviceName(params.device) })}</ThemedText>
        <ThemedText style={styles.sub}>{t("history.scanBody")}</ThemedText>
        {permission?.granted ? (
          <View style={styles.camera}>
            <CameraView
              testID="history-camera"
              style={StyleSheet.absoluteFill}
              barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
              onBarcodeScanned={busy ? undefined : (r: { data: string }) => void onCode(r.data)}
            />
          </View>
        ) : (
          <ScalePressable style={styles.button} contentStyle={{ alignItems: "center" }} onPress={() => void requestPermission()}>
            <ThemedText style={styles.buttonText}>{t("serverPin.allowCamera")}</ThemedText>
          </ScalePressable>
        )}
        <ThemedText style={styles.sub}>{t("history.pasteLabel")}</ThemedText>
        <TextInput testID="history-manual-input" style={styles.input} placeholder={t("history.pastePlaceholder")} autoCapitalize="none" autoCorrect={false} value={manual} onChangeText={setManual} />
        <ScalePressable testID="history-manual-continue" style={styles.button} contentStyle={{ alignItems: "center" }} disabled={busy || !manual.trim()} onPress={() => void onCode(manual)}>
          {busy ? <ActivityIndicator color={colors.onTint} /> : <ThemedText style={styles.buttonText}>{t("register.continue")}</ThemedText>}
        </ScalePressable>
      </ScrollView>
    );
  }

  return (
    <ScrollView contentContainerStyle={styles.container}>
      <ThemedText type="subtitle">{t("history.copyAllTitle", { device: deviceName(scannedDevice) })}</ThemedText>
      <ThemedText style={styles.sub}>
        {t("history.copyAllBody")}
      </ThemedText>
      <ThemedText type="defaultSemiBold">{t("backupCreate.media")}</ThemedText>
      {MEDIA_CHOICES.map((c) => (
        <ScalePressable
          key={c.mode}
          testID={`history-media-${c.mode}`}
          accessibilityRole="radio"
          accessibilityState={{ selected: media === c.mode }}
          style={[styles.option, media === c.mode && styles.optionSelected]}
          contentStyle={{ gap: 4 }}
          onPress={() => setMedia(c.mode)}
        >
          <ThemedText type="defaultSemiBold">{`${media === c.mode ? "● " : "○ "}${c.title}`}</ThemedText>
          <ThemedText style={styles.sub}>{c.detail}</ThemedText>
        </ScalePressable>
      ))}
      <ThemedText type="defaultSemiBold">{t("backupCreate.pinPlaceholder")}</ThemedText>
      <TextInput testID="history-pin" style={styles.input} placeholder={t("common.pinPlaceholder")} secureTextEntry keyboardType="number-pad" autoComplete="off" value={pin} onChangeText={setPin} />
      <ScalePressable testID="history-send" style={styles.button} contentStyle={{ alignItems: "center" }} disabled={busy || pin.length < 4} onPress={() => void onSend()}>
        {busy ? <ActivityIndicator color={colors.onTint} /> : <ThemedText style={styles.buttonText}>{t("history.copyButton")}</ThemedText>}
      </ScalePressable>
      <ScalePressable
        testID="history-rescan"
        style={styles.secondary}
        contentStyle={{ alignItems: "center" }}
        disabled={busy}
        onPress={() => {
          svc.discardScan();
          scannedRef.current = false;
          setScannedDevice(null);
          setPin("");
        }}
      >
        <ThemedText>{t("history.scanAgain")}</ThemedText>
      </ScalePressable>
    </ScrollView>
  );
}

const createStyles = (colors: AppColorScheme) => StyleSheet.create({
  container: { padding: 20, gap: 12 },
  sub: { opacity: 0.75 },
  error: { color: colors.error },
  danger: { color: colors.error, fontWeight: "600" },
  camera: { height: 280, borderRadius: 12, overflow: "hidden" },
  qr: { alignItems: "center", padding: 16, backgroundColor: colors.qrBackground, borderRadius: 12 },
  input: { borderWidth: 1, borderColor: colors.inputBorder, borderRadius: 10, padding: 12, fontSize: 16 },
  button: { backgroundColor: colors.tint, padding: 14, borderRadius: 10, alignItems: "center" },
  buttonText: { color: colors.onTint, fontWeight: "600" },
  secondary: { padding: 12, alignItems: "center" },
  notice: { borderWidth: 1, borderColor: colors.warning, borderRadius: 10, padding: 12, gap: 8 },
  option: { borderWidth: 1, borderColor: colors.surfaceBorder, borderRadius: 10, padding: 12, gap: 4 },
  optionSelected: { borderColor: colors.tint, borderWidth: 2 },
  modalBg: { flex: 1, backgroundColor: colors.overlay, justifyContent: "center", padding: 24 },
  modalCard: { backgroundColor: colors.surfaceElevated, borderRadius: 12, padding: 20, gap: 12 },
});
