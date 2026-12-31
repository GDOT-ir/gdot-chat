/**
 * Safety number (Phase 1 step 9). The number comes from both accounts' master identity keys
 * (MIK), so it stays the same when either side adds or removes devices. From here the user can
 * mark the contact verified (signed with their account key and synced to their other devices),
 * turn strict mode on for this contact, acknowledge device changes, and accept a changed identity.
 */
import { WhatsThis } from "@/components/whats-this";
import type { AppColorScheme } from "@/constants/theme";
import { useColors } from "@/stores/theme-store";
import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import React, { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { Alert, ScrollView, StyleSheet, Switch, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

import { IDENTIFIED_DELIVERY_WARNING } from "@/components/chat/identified-delivery-banner";
import { PolicyHistoryList } from "@/components/identity/policy-history-list";
import { ProfileAvatar } from "@/components/profile-avatar";
import { usePeerProfile } from "@/hooks/use-profile-photo";
import { ThemedText } from "@/components/themed-text";
import { ScalePressable } from "@/components/ui/scale-pressable";
import { useContactTrust } from "@/hooks/use-contact-trust";
import { formatSafetyNumber } from "@/lib/identity/contact-verification";
import type { PolicyHistoryEntry } from "@/lib/identity/policy-history";
import { useAppServices } from "@/lib/services/app-services-context";
import { friendlyErrorMessage } from "@/lib/ui/friendly-error";

import { t, tPlural } from "@/lib/i18n";
export default function SafetyNumberScreen() {
  const colors = useColors();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const router = useRouter();
  const { peerUserId } = useLocalSearchParams<{ peerUserId: string; peerDeviceId?: string }>();
  const { contactTrust, conversationStore, syncService, deviceLinkService, peerDirectory, authStore } = useAppServices();
  const [localUserId, setLocalUserId] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    void authStore?.getUserId?.().then((uid) => { if (alive) setLocalUserId(uid); }, () => undefined);
    return () => { alive = false; };
  }, [authStore]);
  const isSelf = Boolean(peerUserId && localUserId && peerUserId.toLowerCase() === localUserId.toLowerCase());
  const { status, reload } = useContactTrust(peerUserId);
  const uskStale = useSyncExternalStore(
    useCallback(
      (onChange: () => void) => {
        const store = deviceLinkService?.store;
        return store ? store.subscribe(onChange) : () => {};
      },
      [deviceLinkService],
    ),
    () => deviceLinkService?.store?.getState().uskStale ?? false,
    () => false,
  );
  const [fetchedPolicyHistory, setPolicyHistory] = useState<PolicyHistoryEntry[]>([]);
  const policyHistory = peerUserId && peerDirectory?.policyHistoryFor !== undefined ? fetchedPolicyHistory : [];
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loadedConv, setLoadedConv] = useState<{ peerUserId: string; id: string; allowed: boolean; username?: string } | null>(null);
  const [isBlocked, setIsBlocked] = useState(false);
  const peerProfile = usePeerProfile(peerUserId);

  useEffect(() => {
    if (!peerUserId || !syncService?.listBlockedSenders) return;
    let alive = true;
    void syncService.listBlockedSenders().then(
      (list) => {
        if (alive) setIsBlocked(list.some((b) => b.senderUserId === peerUserId));
      },
      () => undefined,
    );
    return () => {
      alive = false;
    };
  }, [peerUserId, syncService]);

  useEffect(() => {
    if (!peerUserId || !peerDirectory?.policyHistoryFor) {
      return;
    }
    let cancelled = false;
    const loadHistory = () => {
      void peerDirectory
        .policyHistoryFor(peerUserId)
        .then((entries) => {
          if (!cancelled) setPolicyHistory(entries);
        })
        .catch(() => {
          if (!cancelled) setPolicyHistory([]);
        });
    };
    loadHistory();
    const unsubscribe = peerDirectory.subscribe?.((uid) => {
      if (uid === peerUserId) loadHistory();
    });
    return () => {
      cancelled = true;
      unsubscribe?.();
    };
  }, [peerUserId, peerDirectory, status?.deviceCount, status?.mikChanged]);

  const run = async (fn: () => Promise<unknown>, after?: () => void) => {
    if (!peerUserId) return;
    setBusy(true);
    setError(null);
    try {
      await fn();
      await reload();
      after?.();
    } catch (e) {
      setError(friendlyErrorMessage(e, t("common.somethingWrong"), "safety-number"));
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    if (!peerUserId || typeof conversationStore?.getByPeer !== "function") {
      return;
    }
    let cancelled = false;
    void conversationStore.getByPeer(peerUserId).then(
      (conv) => {
        if (cancelled) return;
        setLoadedConv(
          conv
            ? { peerUserId, id: conv.id, allowed: conv.allowIdentifiedDelivery === true, username: conv.peerUsername }
            : null,
        );
      },
      () => {
        if (!cancelled) setLoadedConv(null);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [conversationStore, peerUserId]);

  const conversationId =
    peerUserId && loadedConv?.peerUserId === peerUserId ? loadedConv.id : null;
  const allowIdentifiedDelivery =
    peerUserId && loadedConv?.peerUserId === peerUserId ? loadedConv.allowed : false;

  const onToggleIdentifiedDelivery = (next: boolean) => {
    if (!conversationId || !peerUserId) return;
    void run(async () => {
      if (typeof syncService?.setAllowIdentifiedDelivery === "function") {
        await syncService.setAllowIdentifiedDelivery(conversationId, next);
      } else if (typeof conversationStore?.setAllowIdentifiedDelivery === "function") {
        await conversationStore.setAllowIdentifiedDelivery(conversationId, next);
      }
      setLoadedConv({ peerUserId, id: conversationId, allowed: next });
    });
  };

  const onAccept = () =>
    run(
      async () => {
        await contactTrust.acceptMikChange(peerUserId!);
        await syncService.retryIdentityQuarantine(peerUserId!).catch(() => undefined);
      },
      () => router.back(),
    );

  const alerts = status?.unseenAlerts ?? [];
  return (
    <SafeAreaView style={styles.container}>
      <Stack.Screen options={{ title: t("nav.safetyNumber") }} />
      <ScrollView testID="safety-number-scroll" contentContainerStyle={styles.content}>
        {status?.mikChanged ? (
          <ThemedText type="subtitle" style={styles.warn} testID="safety-mik-changed">
            {t("safetyNumber.identityChanged")}
          </ThemedText>
        ) : (
          <ThemedText type="subtitle">{t("safetyNumber.compare")}</ThemedText>
        )}
        <View style={styles.codeBox}>
          <ThemedText style={styles.code} testID="safety-number-code">
            {status?.safetyNumber ? formatSafetyNumber(status.safetyNumber) : status ? t("safetyNumber.notAvailable") : "…"}
          </ThemedText>
        </View>
        <WhatsThis
          testID="safety-number-help"
          text={t("safetyNumber.whatsThis")}
        />
        {status && !status.mikChanged ? (
          <ThemedText testID="safety-verified-state" style={status.verified ? styles.ok : undefined}>
            {status.verified ? t("safetyNumber.verifiedStays") : t("common.notVerified")}
          </ThemedText>
        ) : null}
        {uskStale && !status?.mikChanged ? (
          <View style={styles.staleNote} testID="safety-stale-usk-note">
            <ThemedText style={styles.staleNoteText}>
              {t("safetyNumber.keySyncing")}
            </ThemedText>
          </View>
        ) : null}
        {status ? (
          <ThemedText testID="safety-device-count" style={styles.muted}>
            {status.deviceCount === 1 ? t("safetyNumber.devicesOne") : t("safetyNumber.devicesMany", { count: status.deviceCount })}
            {status.withheldCount > 0
              ? tPlural(status.withheldCount, { one: "safetyNumber.newDeviceWaiting.one", other: "safetyNumber.newDeviceWaiting.other" })
              : ""}
          </ThemedText>
        ) : null}

        {alerts.length > 0 ? (
          <View style={styles.alerts} testID="safety-alerts">
            {alerts.map((a) => (
              <ThemedText key={a.id} style={styles.alertText}>
                • {a.title[0]!.toUpperCase() + a.title.slice(1)}
                
              </ThemedText>
            ))}
            {!status?.mikChanged ? (
              <ScalePressable testID="safety-acknowledge" style={styles.secondary} disabled={busy} onPress={() => void run(() => contactTrust.acknowledge(peerUserId!))}>
                <ThemedText style={styles.secondaryText}>{status?.withheldCount ? t("safetyNumber.approveNewDevices") : t("safetyNumber.seenThis")}</ThemedText>
              </ScalePressable>
            ) : null}
          </View>
        ) : null}

        {status?.mikChanged ? (
          <ScalePressable testID="safety-accept-identity" style={[styles.button, styles.accept]} contentStyle={{ alignItems: "center" }} disabled={busy} onPress={() => void onAccept()}>
            <ThemedText style={styles.buttonText}>{t("safetyNumber.acceptNewIdentity")}</ThemedText>
          </ScalePressable>
        ) : status?.verified ? (
          <ScalePressable testID="safety-unverify" style={[styles.button, styles.neutral]} contentStyle={{ alignItems: "center" }} disabled={busy} onPress={() => void run(() => contactTrust.unverify(peerUserId!))}>
            <ThemedText style={styles.buttonText}>{t("safetyNumber.removeVerification")}</ThemedText>
          </ScalePressable>
        ) : (
          <ScalePressable
            testID="safety-mark-verified"
            style={styles.button}
            contentStyle={{ alignItems: "center" }}
            disabled={busy || !status?.safetyNumber}
            onPress={() => void run(() => contactTrust.markVerified(peerUserId!))}
          >
            <ThemedText style={styles.buttonText}>{t("safetyNumber.markVerified")}</ThemedText>
          </ScalePressable>
        )}

        {status && !status.mikChanged ? (
          <View style={styles.strictRow}>
            <View style={styles.strictText}>
              <ThemedText style={styles.strictTitle}>{t("safetyNumber.askBeforeNewDevices")}</ThemedText>
              <ThemedText style={styles.muted}>
                {t("safetyNumber.askBeforeBody")}
              </ThemedText>
              <WhatsThis
                testID="safety-strict-help"
                text={t("safetyNumber.askBeforeHelp")}
              />
            </View>
            <Switch
              testID="safety-strict-switch"
              value={status.strict}
              disabled={busy}
              onValueChange={(v) => void run(() => contactTrust.setStrict(peerUserId!, v))}
            />
          </View>
        ) : null}

        {conversationId ? (
          <View style={styles.strictRow}>
            <View style={styles.strictText}>
              <ThemedText style={styles.strictTitle}>{t("safetyNumber.letServerSee")}</ThemedText>
              <ThemedText style={styles.muted} testID="allow-identified-delivery-warning">
                {IDENTIFIED_DELIVERY_WARNING}
              </ThemedText>
            </View>
            <Switch
              testID="allow-identified-delivery-toggle"
              value={allowIdentifiedDelivery}
              disabled={busy}
              onValueChange={onToggleIdentifiedDelivery}
            />
          </View>
        ) : null}

        {status && !status.mikChanged ? (
          <PolicyHistoryList
            entries={policyHistory}
            title={t("safetyNumber.approvalsHistory")}
            emptyText={t("safetyNumber.noRuleChanges")}
            testIDPrefix="contact-policy-history"
            compact
          />
        ) : null}

        {peerUserId && !isSelf ? (
          <View style={styles.blockSection}>
            <View style={styles.peerRow}>
              <ProfileAvatar
                testID="contact-info-avatar"
                size={52}
                initials={(peerProfile.displayName || loadedConv?.username || "?").slice(0, 2).toUpperCase()}
                photoUri={peerProfile.fullPhotoUri}
                previewUri={peerProfile.previewUri}
              />
              <View style={styles.strictText}>
                <ThemedText type="defaultSemiBold" testID="contact-info-display-name">
                  {peerProfile.displayName || loadedConv?.username || peerUserId}
                </ThemedText>
                {isBlocked ? (
                  <ThemedText testID="contact-blocked-badge" style={styles.warn}>
                    {t("contact.blockedBadge")}
                  </ThemedText>
                ) : null}
              </View>
            </View>
            <ScalePressable
              testID="contact-block-button"
              accessibilityRole="button"
              disabled={busy}
              onPress={() => {
                if (isBlocked) {
                  void run(
                    async () => {
                      await syncService.unblockSender(`user:${peerUserId.toLowerCase()}`);
                      setIsBlocked(false);
                    },
                  );
                  return;
                }
                const label = peerProfile.displayName || loadedConv?.username || peerUserId;
                Alert.alert(
                  t("contact.blockConfirmTitle", { name: label }),
                  t("contact.blockConfirmBody"),
                  [
                    { text: t("common.cancel"), style: "cancel" },
                    {
                      text: t("contact.blockConfirmButton"),
                      style: "destructive",
                      onPress: () =>
                        void run(async () => {
                          await syncService.blockSender({
                            senderUserId: peerUserId,
                            senderUsername: loadedConv?.username,
                          });
                          setIsBlocked(true);
                        }),
                    },
                  ],
                );
              }}
              style={[styles.button, isBlocked ? styles.neutral : styles.blockBtn]}
              contentStyle={styles.blockBtnContent}
            >
              <ThemedText style={styles.buttonText}>
                {isBlocked ? t("contact.unblockAction") : t("contact.blockAction")}
              </ThemedText>
            </ScalePressable>
          </View>
        ) : null}

        {error ? (
          <ThemedText style={styles.error} testID="safety-error">
            {error}
          </ThemedText>
        ) : null}
      </ScrollView>
    </SafeAreaView>
  );
}

const createStyles = (colors: AppColorScheme) => StyleSheet.create({
  container: { flex: 1 },
  content: { padding: 20, gap: 16 },
  warn: { color: colors.error },
  ok: { color: colors.success, fontWeight: "600" },
  muted: { opacity: 0.75, lineHeight: 20 },
  codeBox: { padding: 16, borderRadius: 12, backgroundColor: colors.infoSurface },
  code: { fontSize: 18, fontFamily: "monospace", lineHeight: 28 },
  staleNote: { padding: 12, borderRadius: 12, backgroundColor: colors.infoSurface },
  staleNoteText: { lineHeight: 20, opacity: 0.85 },
  alerts: { gap: 6, padding: 12, borderRadius: 12, backgroundColor: colors.warningSurface },
  alertText: { lineHeight: 20 },
  button: { backgroundColor: colors.success, padding: 14, borderRadius: 10, alignItems: "center" },
  accept: { backgroundColor: colors.warning },
  neutral: { backgroundColor: colors.textMuted },
  buttonText: { color: colors.onSuccess, fontWeight: "600" },
  secondary: { alignSelf: "flex-start", paddingHorizontal: 12, paddingVertical: 8, borderRadius: 8, backgroundColor: colors.overlaySubtle },
  secondaryText: { fontWeight: "600" },
  strictRow: { flexDirection: "row", alignItems: "center", gap: 12 },
  strictText: { flex: 1, gap: 4 },
  strictTitle: { fontWeight: "600" },
  blockSection: { gap: 12, paddingTop: 4 },
  peerRow: { flexDirection: "row", alignItems: "center", gap: 12 },
  blockBtn: { backgroundColor: colors.error },
  blockBtnContent: { alignItems: "center", justifyContent: "center" },
  error: { color: colors.error },
});
