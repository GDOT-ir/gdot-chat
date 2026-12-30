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
import { ScrollView, StyleSheet, Switch, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

import { IDENTIFIED_DELIVERY_WARNING } from "@/components/chat/identified-delivery-banner";
import { PolicyHistoryList } from "@/components/identity/policy-history-list";
import { ThemedText } from "@/components/themed-text";
import { ScalePressable } from "@/components/ui/scale-pressable";
import { useContactTrust } from "@/hooks/use-contact-trust";
import { formatSafetyNumber } from "@/lib/identity/contact-verification";
import type { PolicyHistoryEntry } from "@/lib/identity/policy-history";
import { useAppServices } from "@/lib/services/app-services-context";
import { friendlyErrorMessage } from "@/lib/ui/friendly-error";

export default function SafetyNumberScreen() {
  const colors = useColors();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const router = useRouter();
  const { peerUserId } = useLocalSearchParams<{ peerUserId: string; peerDeviceId?: string }>();
  const { contactTrust, conversationStore, syncService, deviceLinkService, peerDirectory } = useAppServices();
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
  const [loadedConv, setLoadedConv] = useState<{ peerUserId: string; id: string; allowed: boolean } | null>(null);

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
      setError(friendlyErrorMessage(e, "Something went wrong. Try again.", "safety-number"));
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
            ? { peerUserId, id: conv.id, allowed: conv.allowIdentifiedDelivery === true }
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
      <Stack.Screen options={{ title: "Safety number" }} />
      <ScrollView contentContainerStyle={styles.content}>
        {status?.mikChanged ? (
          <ThemedText type="subtitle" style={styles.warn} testID="safety-mik-changed">
            This contact&apos;s identity changed. The number below is for their new identity. Compare it with them in person before you accept it.
          </ThemedText>
        ) : (
          <ThemedText type="subtitle">Compare this number with your contact in person</ThemedText>
        )}
        <View style={styles.codeBox}>
          <ThemedText style={styles.code} testID="safety-number-code">
            {status?.safetyNumber ? formatSafetyNumber(status.safetyNumber) : status ? "Not available yet" : "…"}
          </ThemedText>
        </View>
        <WhatsThis
          testID="safety-number-help"
          text="This safety number is unique to you and this contact. If you both see the same number, nobody is secretly in the middle."
        />
        {status && !status.mikChanged ? (
          <ThemedText testID="safety-verified-state" style={status.verified ? styles.ok : undefined}>
            {status.verified ? "✓ Verified — stays verified when they add or remove devices." : "Not verified"}
          </ThemedText>
        ) : null}
        {uskStale && !status?.mikChanged ? (
          <View style={styles.staleNote} testID="safety-stale-usk-note">
            <ThemedText style={styles.staleNoteText}>
              This phone is still getting your latest account key. Verifications made here stay saved on this phone and will sync to your other devices once this phone&apos;s key finishes syncing.
            </ThemedText>
          </View>
        ) : null}
        {status ? (
          <ThemedText testID="safety-device-count" style={styles.muted}>
            {status.deviceCount === 1 ? "1 device gets your messages." : `${status.deviceCount} devices get your messages.`}
            {status.withheldCount > 0
              ? ` ${status.withheldCount === 1 ? "1 new device is" : `${status.withheldCount} new devices are`} waiting for your approval.`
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
                <ThemedText style={styles.secondaryText}>{status?.withheldCount ? "Approve new devices" : "OK, I've seen this"}</ThemedText>
              </ScalePressable>
            ) : null}
          </View>
        ) : null}

        {status?.mikChanged ? (
          <ScalePressable testID="safety-accept-identity" style={[styles.button, styles.accept]} contentStyle={{ alignItems: "center" }} disabled={busy} onPress={() => void onAccept()}>
            <ThemedText style={styles.buttonText}>Accept new identity</ThemedText>
          </ScalePressable>
        ) : status?.verified ? (
          <ScalePressable testID="safety-unverify" style={[styles.button, styles.neutral]} contentStyle={{ alignItems: "center" }} disabled={busy} onPress={() => void run(() => contactTrust.unverify(peerUserId!))}>
            <ThemedText style={styles.buttonText}>Remove verification</ThemedText>
          </ScalePressable>
        ) : (
          <ScalePressable
            testID="safety-mark-verified"
            style={styles.button}
            contentStyle={{ alignItems: "center" }}
            disabled={busy || !status?.safetyNumber}
            onPress={() => void run(() => contactTrust.markVerified(peerUserId!))}
          >
            <ThemedText style={styles.buttonText}>Mark verified</ThemedText>
          </ScalePressable>
        )}

        {status && !status.mikChanged ? (
          <View style={styles.strictRow}>
            <View style={styles.strictText}>
              <ThemedText style={styles.strictTitle}>Ask me before their new devices get my messages</ThemedText>
              <ThemedText style={styles.muted}>
                New devices of this contact get your messages only after you approve them here. You are always told about device changes.
              </ThemedText>
              <WhatsThis
                testID="safety-strict-help"
                text="Off by default. When on, if this contact adds a new phone, your messages are not sent to that phone until you approve it here."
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
              <ThemedText style={styles.strictTitle}>Let the server see who sends messages in this chat</ThemedText>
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
            title="History of device approvals"
            emptyText="No rule changes recorded."
            testIDPrefix="contact-policy-history"
            compact
          />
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
  error: { color: colors.error },
});
