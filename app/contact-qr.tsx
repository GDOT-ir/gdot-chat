import { CameraView, useCameraPermissions } from "expo-camera";
import { Stack, useRouter } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  Platform,
  Pressable,
  ScrollView,
  Share,
  StyleSheet,
  TextInput,
  View,
} from "react-native";
import QRCode from "react-native-qrcode-svg";
import { SafeAreaView } from "react-native-safe-area-context";

import { ThemedText } from "@/components/themed-text";
import { ScalePressable } from "@/components/ui/scale-pressable";
import type { AppColorScheme } from "@/constants/theme";
import { revealUskSeed } from "@/lib/identity/account-setup";
import { zeroize } from "@/lib/identity/bytes";
import {
  acceptContactInvite,
  computeMikFingerprint,
  createSignedContactInvite,
  encodeContactInviteLink,
  type ContactInvitePayloadV1,
  type ContactInviteRejectReason,
} from "@/lib/identity/contact-qr";
import { normalizeServerDomain } from "@/lib/federation/handle-parser";
import {
  consumePendingContactInvite,
  subscribePendingContactInvite,
} from "@/lib/navigation/pending-contact-invite";
import { useAppServices } from "@/lib/services/app-services-context";
import { useColors } from "@/stores/theme-store";
import { friendlyErrorMessage } from "@/lib/ui/friendly-error";

import { t } from "@/lib/i18n";
type TabMode = "my" | "scan";

function rejectReasonMessage(reason: ContactInviteRejectReason): string {
  switch (reason) {
    case "expired":
      return t("contactQr.errExpired");
    case "not_yet_valid":
      return t("contactQr.errFuture");
    case "ttl_too_long":
      return t("contactQr.errInvalid");
    case "query_forbidden":
      return t("contactQr.errInvalid");
    case "too_long":
      return t("contactQr.errTooLong");
    case "unsupported_version":
      return t("contactQr.errInvalid");
    case "invalid_devices":
      return t("contactQr.errInvalid");
    case "self_invite":
      return t("contactQr.errOwn");
    case "unverified_identity":
      return t("contactQr.errDirectory");
    case "mik_mismatch":
      return t("contactQr.errMikMismatch");
    case "device_not_active":
      return t("contactQr.errDeviceInactive");
    case "invalid_signature":
      return t("contactQr.errTampered");
    case "invalid_format":
    default:
      return t("contactQr.errNotGdot");
  }
}

function formatFingerprintPreview(hex: string): string {
  const clean = hex.slice(0, 16).toUpperCase();
  return clean.match(/.{1,4}/g)?.join(" ") ?? clean;
}

export default function ContactQrScreen() {
  const colors = useColors();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const router = useRouter();
  const services = useAppServices();
  const [permission, requestPermission] = useCameraPermissions();

  const [initialIncoming] = useState<string | null>(() => consumePendingContactInvite());
  const [tab, setTab] = useState<TabMode>(() => (initialIncoming ? "scan" : "my"));
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [payload, setPayload] = useState<ContactInvitePayloadV1 | null>(null);
  const [inviteLink, setInviteLink] = useState<string | null>(null);

  const [linkInput, setLinkInput] = useState(() => initialIncoming ?? "");
  const [accepting, setAccepting] = useState(false);
  const [acceptStatus, setAcceptStatus] = useState<string | null>(null);
  const [acceptError, setAcceptError] = useState<string | null>(null);
  const scanLockedRef = useRef(false);

  const buildOwnInvite = useCallback(async () => {
    setLoading(true);
    setError(null);
    let uskSeed: Uint8Array | null = null;
    try {
      const own = await services.ownIdentityStore.get();
      const local = await services.identityStore.getLocalIdentity();
      if (!own || !local) {
        setError(t("contactQr.finishSetup"));
        return;
      }
      const latestList = await services.deviceListStore.latest(own.userId);
      if (!latestList) {
        setError(t("contactQr.devicesNotLoaded"));
        return;
      }
      const activeDeviceIds = latestList.signed.list.devices
        .filter((d) => d.state === "ACTIVE")
        .map((d) => d.deviceId);
      const devices = await services.sealedSenderService.getOwnDevicesDeliveryKeys(
        activeDeviceIds,
        local.deviceId,
      );
      uskSeed = await revealUskSeed(services.hardwareKeys, own);
      let rawDomain: string | null | undefined = null;
      if (typeof services.getLocalServerDomain === "function") {
        rawDomain = await services.getLocalServerDomain().catch(() => null);
      } else if (services.apiClient?.get) {
        const info = await services.apiClient
          .get<{ serverDomain?: string | null }>("/server/info")
          .catch(() => null);
        rawDomain = info?.serverDomain ?? null;
      }
      const serverDomain = normalizeServerDomain(rawDomain ?? null) ?? "";
      const next = createSignedContactInvite({
        userId: own.userId,
        serverDomain,
        devices,
        mikPublic: latestList.signed.list.mikPublic,
        uskSeed,
      });
      setPayload(next);
      setInviteLink(encodeContactInviteLink(next));
    } catch (e) {
      setError(friendlyErrorMessage(e, t("contactQr.generateFailed"), "contact-qr"));
    } finally {
      if (uskSeed) zeroize(uskSeed);
      setLoading(false);
    }
  }, [services]);

  useEffect(() => {
    const t = setTimeout(() => {
      void buildOwnInvite();
    }, 0);
    return () => clearTimeout(t);
  }, [buildOwnInvite]);

  useEffect(() => {
    return subscribePendingContactInvite(() => {
      const next = consumePendingContactInvite();
      if (!next) return;
      scanLockedRef.current = false;
      setAcceptError(null);
      setAcceptStatus(null);
      setLinkInput(next);
      setTab("scan");
    });
  }, []);

  const handleAccept = useCallback(
    async (raw: string) => {
      const trimmed = raw.trim();
      if (!trimmed) {
        setAcceptError(t("contactQr.pasteOrScan"));
        return;
      }
      setAccepting(true);
      setAcceptError(null);
      setAcceptStatus(null);
      try {
        const own = await services.ownIdentityStore.get();
        let targetConversationId: string | null = null;
        const result = await acceptContactInvite(trimmed, {
          localUserId: own?.userId ?? null,
          peerDirectory: services.peerDirectory,
          deviceListStore: services.deviceListStore,
          rememberPeerDeliveryKey: (deviceId, keyBase64, updatedAt) =>
            services.sealedSenderService.rememberPeerDeliveryKey(deviceId, keyBase64, updatedAt),
          ensureConversation: async ({ userId, serverDomain, primaryDeviceId }) => {
            const existing = await services.conversationStore.getByPeer(userId);
            if (existing) {
              targetConversationId = existing.id;
              return existing;
            }
            const conv = {
              id: "conv:" + userId,
              peerUserId: userId,
              peerUsername: userId.slice(0, 8),
              peerDeviceId: primaryDeviceId,
              peerServerDomain: serverDomain || undefined,
              lastMessagePreview: "",
              lastMessageAt: Date.now(),
              unreadCount: 0,
            };
            await services.conversationStore.upsert(conv);
            targetConversationId = conv.id;
            return conv;
          },
        });
        if (!result.ok) {
          setAcceptError(rejectReasonMessage(result.reason));
          scanLockedRef.current = false;
          return;
        }
        const openId = targetConversationId ?? "conv:" + result.userId;
        setAcceptStatus(t("contactQr.verifiedStatus"));
        Alert.alert(
          t("contactQr.addedTitle"),
          t("contactQr.verifiedStatus"),
          [
            {
              text: t("contactQr.openChat"),
              onPress: () =>
                router.replace({
                  pathname: "/ChatRoom",
                  params: { id: openId, name: result.userId.slice(0, 8) },
                }),
            },
          ],
        );
      } catch (e) {
        setAcceptError(friendlyErrorMessage(e, t("contactQr.verifyFailed"), "contact-qr"));
        scanLockedRef.current = false;
      } finally {
        setAccepting(false);
      }
    },
    [router, services],
  );

  const handleShare = useCallback(async () => {
    if (!inviteLink) return;
    try {
      await Share.share({
        message: inviteLink,
        title: t("contactQr.shareTitle"),
      });
    } catch {
      // User dismissed share sheet.
    }
  }, [inviteLink]);


  const mikPreview = useMemo(() => {
    if (!payload) return "";
    return formatFingerprintPreview(payload.mikFingerprint);
  }, [payload]);

  const expiresLabel = useMemo(() => {
    if (!payload) return "";
    return new Date(payload.expiresAt).toLocaleString();
  }, [payload]);

  return (
    <SafeAreaView style={styles.safeArea} edges={["bottom"]}>
      <Stack.Screen
        options={{
          title: t("contactQr.title"),
          headerStyle: { backgroundColor: colors.background },
          headerTintColor: colors.text,
          headerShadowVisible: false,
        }}
      />
      <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        <View style={styles.tabs}>
          <Pressable
            testID="contact-qr-tab-my"
            accessibilityRole="button"
            accessibilityLabel={t("contactQr.myTabA11y")}
            accessibilityState={{ selected: tab === "my" }}
            onPress={() => setTab("my")}
            style={[styles.tabBtn, tab === "my" && styles.tabBtnActive]}
          >
            <ThemedText style={[styles.tabText, tab === "my" && styles.tabTextActive]}>
              {t("contactQr.myTab")}
            </ThemedText>
          </Pressable>
          <Pressable
            testID="contact-qr-tab-scan"
            accessibilityRole="button"
            accessibilityLabel={t("contactQr.scanTabA11y")}
            accessibilityState={{ selected: tab === "scan" }}
            onPress={() => {
              scanLockedRef.current = false;
              setTab("scan");
            }}
            style={[styles.tabBtn, tab === "scan" && styles.tabBtnActive]}
          >
            <ThemedText style={[styles.tabText, tab === "scan" && styles.tabTextActive]}>
              {t("contactQr.scanTab")}
            </ThemedText>
          </Pressable>
        </View>

        {tab === "my" ? (
          <View style={styles.card}>
            {loading ? (
              <ActivityIndicator size="large" color={colors.tint} />
            ) : error ? (
              <ThemedText accessibilityRole="alert" style={styles.errorText}>
                {error}
              </ThemedText>
            ) : inviteLink && payload ? (
              <>
                <View
                  testID="contact-qr-code-container"
                  accessible
                  accessibilityLabel={t("contactQr.qrA11y")}
                  style={styles.qrFrame}
                >
                  <QRCode value={inviteLink} size={220} />
                </View>
                <ThemedText style={styles.metaLabel}>
                  {t("contactQr.securityId")} {mikPreview}
                </ThemedText>
                <ThemedText testID="contact-qr-device-count" style={styles.metaLabel}>
                  {t("contactQr.includedDevices")} {payload.devices.length}
                </ThemedText>
                <ThemedText style={styles.metaLabel}>{t("contactQr.expires")} {expiresLabel}</ThemedText>
                <ThemedText style={styles.note}>
                  {t("contactQr.anyoneCanAdd")}
                </ThemedText>
                <ThemedText
                  testID="contact-qr-link-text"
                  selectable
                  accessibilityLabel={t("contactQr.linkA11y")}
                  style={styles.linkBox}
                  numberOfLines={3}
                >
                  {inviteLink}
                </ThemedText>
                <ScalePressable
                  testID="contact-qr-share-button"
                  accessibilityRole="button"
                  accessibilityLabel={t("contactQr.shareA11y")}
                  onPress={() => void handleShare()}
                  style={styles.primaryBtn}
                  contentStyle={{ alignItems: "center" }}
                >
                  <ThemedText style={styles.primaryBtnText}>{t("contactQr.share")}</ThemedText>
                </ScalePressable>
              </>
            ) : null}
          </View>
        ) : (
          <View style={styles.card}>
            {Platform.OS !== "web" && permission?.granted ? (
              <View style={styles.cameraWrap}>
                <CameraView
                  style={styles.camera}
                  barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
                  onBarcodeScanned={({ data }) => {
                    if (scanLockedRef.current || accepting) return;
                    scanLockedRef.current = true;
                    setLinkInput(data);
                    void handleAccept(data);
                  }}
                />
              </View>
            ) : Platform.OS !== "web" ? (
              <ScalePressable
                accessibilityRole="button"
                accessibilityLabel={t("contactQr.enableCameraA11y")}
                onPress={() => void requestPermission()}
                style={styles.secondaryBtn}
                contentStyle={{ alignItems: "center" }}
              >
                <ThemedText style={styles.secondaryBtnText}>{t("contactQr.enableCamera")}</ThemedText>
              </ScalePressable>
            ) : null}

            <ThemedText style={styles.metaLabel}>{t("contactQr.orPaste")}</ThemedText>
            <TextInput
              testID="contact-qr-paste-input"
              accessibilityLabel={t("contactQr.inputA11y")}
              placeholder="gdotchat://contact#..."
              placeholderTextColor={colors.textMuted}
              autoCapitalize="none"
              autoCorrect={false}
              value={linkInput}
              onChangeText={(text) => {
                setLinkInput(text);
                setAcceptError(null);
              }}
              style={styles.input}
            />
            {acceptError ? (
              <ThemedText
                testID="contact-qr-error"
                accessibilityRole="alert"
                style={styles.errorText}
              >
                {acceptError}
              </ThemedText>
            ) : null}
            {acceptStatus ? (
              <ThemedText testID="contact-qr-status" style={styles.successText}>
                {acceptStatus}
              </ThemedText>
            ) : null}
            <ScalePressable
              testID="contact-qr-verify-button"
              accessibilityRole="button"
              accessibilityLabel={t("contactQr.verifyA11y")}
              disabled={accepting}
              onPress={() => void handleAccept(linkInput)}
              style={styles.primaryBtn}
              contentStyle={{ alignItems: "center" }}
            >
              <ThemedText style={styles.primaryBtnText}>
                {accepting ? t("contactQr.verifying") : t("contactQr.verifyAdd")}
              </ThemedText>
            </ScalePressable>
          </View>
        )}
      </ScrollView>
    </SafeAreaView>
  );
}

// Re-export helper reference kept strictly for static check clarity.
export { computeMikFingerprint };

function createStyles(colors: AppColorScheme) {
  return StyleSheet.create({
    safeArea: { flex: 1, backgroundColor: colors.background },
    content: { padding: 20, gap: 16 },
    tabs: { flexDirection: "row", gap: 8 },
    tabBtn: {
      flex: 1,
      paddingVertical: 10,
      borderRadius: 12,
      borderWidth: 1,
      borderColor: colors.surfaceBorder,
      backgroundColor: colors.inputFill,
      alignItems: "center",
    },
    tabBtnActive: {
      backgroundColor: colors.tint,
      borderColor: colors.tint,
    },
    tabText: { fontSize: 14, fontWeight: "600", color: colors.text },
    tabTextActive: { color: colors.onTint },
    card: {
      padding: 18,
      borderRadius: 16,
      borderWidth: 1,
      borderColor: colors.surfaceBorder,
      backgroundColor: colors.surfaceElevated,
      gap: 12,
      alignItems: "stretch",
    },
    qrFrame: {
      alignSelf: "center",
      padding: 12,
      borderRadius: 14,
      borderWidth: 1,
      borderColor: colors.surfaceBorder,
      backgroundColor: colors.qrBackground,
    },
    metaLabel: { fontSize: 13, color: colors.textMuted, textAlign: "center" },
    note: { fontSize: 12, lineHeight: 17, color: colors.textMuted, textAlign: "center" },
    linkBox: {
      fontSize: 11,
      padding: 10,
      borderRadius: 10,
      borderWidth: 1,
      borderColor: colors.surfaceBorder,
      backgroundColor: colors.inputFill,
      color: colors.text,
    },
    primaryBtn: {
      paddingVertical: 12,
      borderRadius: 12,
      backgroundColor: colors.tint,
      alignItems: "center",
    },
    primaryBtnText: { fontSize: 14, fontWeight: "600", color: colors.onTint },
    secondaryBtn: {
      paddingVertical: 11,
      borderRadius: 12,
      borderWidth: 1,
      borderColor: colors.surfaceBorder,
      backgroundColor: colors.inputFill,
      alignItems: "center",
    },
    secondaryBtnText: { fontSize: 14, fontWeight: "600", color: colors.text },
    cameraWrap: { height: 260, borderRadius: 12, overflow: "hidden" },
    camera: { flex: 1 },
    input: {
      borderWidth: 1,
      borderColor: colors.surfaceBorder,
      backgroundColor: colors.inputFill,
      color: colors.text,
      borderRadius: 12,
      paddingHorizontal: 12,
      paddingVertical: 10,
      fontSize: 13,
    },
    errorText: { fontSize: 13, color: colors.error, textAlign: "center" },
    successText: { fontSize: 13, color: colors.success, textAlign: "center" },
  });
}
