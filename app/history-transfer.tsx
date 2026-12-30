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

const MEDIA_CHOICES: { mode: MediaMode; title: string; detail: string }[] = [
  { mode: "all", title: "All photos, videos, voice notes and files", detail: "Everything, including media this phone never opened if it is still on the server. Can be large." },
  { mode: "recent", title: "Media from the last 30 days", detail: "Older media shows as a preview and can be downloaded later if the sender's copy still exists." },
  { mode: "previews", title: "Previews only", detail: "Only messages and small previews. The quickest option." },
];

export function formatBytes(n: number): string {
  if (n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024))} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function progressText(s: Pick<HistoryUiState, "messages" | "bytes" | "estimateBytes" | "role">): string {
  const verb = s.role === "source" ? "Sent" : "Received";
  const est = s.estimateBytes > 0 ? ` of about ${formatBytes(s.estimateBytes)}` : "";
  return `${verb} ${s.messages} messages · ${formatBytes(s.bytes)}${est}`;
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
  const deviceName = (id: string | null | undefined) => devices.find((d) => d.deviceId === id)?.name ?? "your other phone";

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
      setLeaveError("Wrong PIN.");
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
        if (!gone) setError(friendlyErrorMessage(e, "Could not start.", "history-transfer"));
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
          throw new Error(`This QR code is from a different device, not “${deviceName(params.device)}”.`);
        }
        scannedRef.current = true;
        setScannedDevice(r.deviceId);
        setError(null);
      } catch (e) {
        Alert.alert("Can't use this code", friendlyErrorMessage(e, "This code is not valid.", "history-transfer"));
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
      Alert.alert("Could not start", /AUTH_FAILED|PIN|wrong/i.test(msg) ? "Wrong PIN." : msg);
      setPin("");
    } finally {
      setBusy(false);
    }
  };

  const onCancel = () =>
    Alert.alert("Stop copying chats?", "Chats already copied to the new phone are removed again. You can start over later.", [
      { text: "Keep going", style: "cancel" },
      { text: "Stop", style: "destructive", onPress: () => void svc.cancel() },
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
            <ThemedText type="subtitle">Waiting for {peer}</ThemedText>
            <ThemedText style={styles.sub}>Keep the app open on both phones.</ThemedText>
            <ActivityIndicator />
          </>
        ) : null}
        {ui.phase === "sending" || ui.phase === "receiving" || ui.phase === "finishing" ? (
          <>
            <ThemedText type="subtitle">{ui.role === "source" ? `Copying your chats to ${peer}` : `Copying your chats from ${peer}`}</ThemedText>
            <ThemedText testID="history-progress-text">{progressText(ui)}</ThemedText>
            <ActivityIndicator />
            <ThemedText style={styles.sub}>Keep the app open on both phones and stay online. The screen stays on while copying. If the connection drops it continues where it stopped.</ThemedText>
          </>
        ) : null}
        {ui.phase === "paused" ? (
          <View style={styles.notice} testID="history-paused">
            <ThemedText type="defaultSemiBold">Paused</ThemedText>
            <ThemedText style={styles.sub}>{ui.error ?? "The other phone stopped answering."} {progressText(ui)}</ThemedText>
            <ScalePressable testID="history-resume" style={styles.button} contentStyle={{ alignItems: "center" }} onPress={() => void svc.resume()}>
              <ThemedText style={styles.buttonText}>Continue</ThemedText>
            </ScalePressable>
          </View>
        ) : null}
        {ui.phase === "done" ? (
          <>
            <ThemedText type="subtitle" testID="history-done">All chats copied</ThemedText>
            <ThemedText>{progressText(ui)}</ThemedText>
            <ScalePressable testID="history-close" style={styles.button} contentStyle={{ alignItems: "center" }} onPress={close}>
              <ThemedText style={styles.buttonText}>Done</ThemedText>
            </ScalePressable>
          </>
        ) : null}
        {ui.phase === "failed" || ui.phase === "cancelled" ? (
          <>
            <ThemedText type="subtitle" testID="history-ended">{ui.phase === "failed" ? "Copying failed" : "Copying stopped"}</ThemedText>
            {ui.error ? <ThemedText style={styles.error}>{ui.error}</ThemedText> : null}
            <ThemedText style={styles.sub}>Nothing half-copied stays on the new phone. You can start again from Devices.</ThemedText>
            <ScalePressable testID="history-close" style={styles.button} contentStyle={{ alignItems: "center" }} onPress={close}>
              <ThemedText style={styles.buttonText}>Close</ThemedText>
            </ScalePressable>
          </>
        ) : null}
        <Modal visible={leaveAsk} transparent animationType="fade" onRequestClose={() => setLeaveAsk(false)}>
          <View style={styles.modalBg}>
            <View style={styles.modalCard} testID="history-leave-dialog">
              <ThemedText type="defaultSemiBold">Enter your PIN to leave</ThemedText>
              <ThemedText style={styles.sub}>Copying keeps going while this screen is open. Leaving does not stop it; you can come back from Devices.</ThemedText>
              <TextInput testID="history-leave-pin" style={styles.input} placeholder="PIN" secureTextEntry keyboardType="number-pad" autoComplete="off" value={leavePin} onChangeText={setLeavePin} />
              {leaveError ? <ThemedText style={styles.error} testID="history-leave-error">{leaveError}</ThemedText> : null}
              <ScalePressable testID="history-leave-confirm" style={styles.button} contentStyle={{ alignItems: "center" }} disabled={leaveBusy || leavePin.length < 4} onPress={() => void confirmLeave()}>
                {leaveBusy ? <ActivityIndicator color={colors.onTint} /> : <ThemedText style={styles.buttonText}>Leave</ThemedText>}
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
                <ThemedText>Stay</ThemedText>
              </ScalePressable>
            </View>
          </View>
        </Modal>
        {ui.phase === "waiting" || ui.phase === "sending" || ui.phase === "receiving" || ui.phase === "paused" ? (
          <ScalePressable testID="history-cancel" style={styles.secondary} contentStyle={{ alignItems: "center" }} onPress={onCancel}>
            <ThemedText style={styles.danger}>Stop</ThemedText>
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
        <ThemedText type="subtitle">Get your chats on this phone</ThemedText>
        <ThemedText style={styles.sub}>
          On your old phone open Devices, tap “Send chats” next to this phone and scan this code. The old phone asks for its PIN. Keep both phones next to each other.
        </ThemedText>
        {error ? <ThemedText style={styles.error} testID="history-error">{error}</ThemedText> : null}
        {ui.error ? <ThemedText style={styles.error} testID="history-error">{ui.error}</ThemedText> : null}
        {ui.qrText && left > 0 ? (
          <>
            <View style={styles.qr} testID="history-qr">
              <QRCode value={ui.qrText} size={240} />
            </View>
            <ThemedText style={styles.sub} testID="history-qr-expiry">{`This code works once and expires in ${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}.`}</ThemedText>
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
              void svc.startReceive().catch((e: unknown) => setError(friendlyErrorMessage(e, "Could not start.", "history-transfer")));
            }}
          >
            <ThemedText style={styles.buttonText}>Show a new code</ThemedText>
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
          <ThemedText>Not now</ThemedText>
        </ScalePressable>
      </ScrollView>
    );
  }

  // ---------------- old phone: scan, then confirm ----------------
  if (!scannedDevice) {
    return (
      <ScrollView contentContainerStyle={styles.container}>
        <ThemedText type="subtitle">Scan the code on {deviceName(params.device)}</ThemedText>
        <ThemedText style={styles.sub}>On the other phone open Devices and tap “Get chats from another phone”. It shows a QR code.</ThemedText>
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
            <ThemedText style={styles.buttonText}>Allow camera</ThemedText>
          </ScalePressable>
        )}
        <ThemedText style={styles.sub}>Or paste the code text:</ThemedText>
        <TextInput testID="history-manual-input" style={styles.input} placeholder="gdot-hist:v1:…" autoCapitalize="none" autoCorrect={false} value={manual} onChangeText={setManual} />
        <ScalePressable testID="history-manual-continue" style={styles.button} contentStyle={{ alignItems: "center" }} disabled={busy || !manual.trim()} onPress={() => void onCode(manual)}>
          {busy ? <ActivityIndicator color={colors.onTint} /> : <ThemedText style={styles.buttonText}>Continue</ThemedText>}
        </ScalePressable>
      </ScrollView>
    );
  }

  return (
    <ScrollView contentContainerStyle={styles.container}>
      <ThemedText type="subtitle">Copy all your chats to “{deviceName(scannedDevice)}”?</ThemedText>
      <ThemedText style={styles.sub}>
        Every 1:1 chat and group on this phone is copied, end-to-end encrypted. The server only passes on scrambled pieces and deletes each one as soon as the other phone has it (at most after 24 hours).
      </ThemedText>
      <ThemedText type="defaultSemiBold">Media</ThemedText>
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
      <ThemedText type="defaultSemiBold">Your app PIN</ThemedText>
      <TextInput testID="history-pin" style={styles.input} placeholder="PIN" secureTextEntry keyboardType="number-pad" autoComplete="off" value={pin} onChangeText={setPin} />
      <ScalePressable testID="history-send" style={styles.button} contentStyle={{ alignItems: "center" }} disabled={busy || pin.length < 4} onPress={() => void onSend()}>
        {busy ? <ActivityIndicator color={colors.onTint} /> : <ThemedText style={styles.buttonText}>Copy chats</ThemedText>}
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
        <ThemedText>Scan again</ThemedText>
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
