/**
 * Plain-language UI (B): the single "Advanced" section at the bottom of Settings.
 * Holds technical options most people never need. Defaults stay in effect when it is
 * never opened, because moving an entry point does not change any stored setting.
 */
import { type Href, useLocalSearchParams, useRouter } from "expo-router";
import React, { useEffect, useState } from "react";
import { StyleSheet, View } from "react-native";

import { FederationStatusCard } from "@/components/federation/federation-status-card";
import { MeshCard } from "@/components/mesh/mesh-card";
import { SettingsRows, SettingsSection } from "@/components/settings-section";
import { ThemedText } from "@/components/themed-text";
import { ScalePressable } from "@/components/ui/scale-pressable";
import { WhatsThis } from "@/components/whats-this";
import type { SettingsItem } from "@/constants/profile-data";
import { shortId } from "@/lib/profile/display";
import { activeProfile } from "@/lib/servers/active-profile";
import { useAppServices } from "@/lib/services/app-services-context";
import { friendlyErrorMessage } from "@/lib/ui/friendly-error";
import { useColors } from "@/stores/theme-store";

type Props = {
  items: Record<string, SettingsItem>;
  onToggle: (id: string, enabled: boolean) => void;
};

function LinkRow({ label, testID, onPress, disabled }: { label: string; testID: string; onPress: () => void; disabled?: boolean }) {
  const colors = useColors();
  return (
    <ScalePressable
      testID={testID}
      accessibilityRole="button"
      disabled={disabled}
      onPress={onPress}
      style={[styles.row, { backgroundColor: colors.surfaceElevated, borderColor: colors.surfaceBorder, opacity: disabled ? 0.5 : 1 }]}
      contentStyle={styles.rowContent}
    >
      <ThemedText type="defaultSemiBold" style={styles.rowLabel}>{label}</ThemedText>
      <ThemedText style={{ color: colors.textMuted }}>›</ThemedText>
    </ScalePressable>
  );
}

/** Account IDs, loaded only while Advanced is open (moved here from the Profile tab). */
function AccountIds() {
  const colors = useColors();
  const { identityStore } = useAppServices();
  const [ids, setIds] = useState<{ userId: string; deviceId: string; registrationId: number | null }>({
    userId: "",
    deviceId: "",
    registrationId: null,
  });
  useEffect(() => {
    let alive = true;
    Promise.resolve(identityStore?.getLocalIdentity?.())
      .then((identity) => {
        if (!alive || !identity) return;
        setIds({
          userId: identity.userId ?? "",
          deviceId: identity.deviceId ?? "",
          registrationId: identity.registrationId ?? null,
        });
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [identityStore]);
  return (
    <View style={[styles.card, { backgroundColor: colors.surfaceElevated, borderColor: colors.surfaceBorder }]} testID="settings-advanced-ids">
      <ThemedText type="defaultSemiBold">Account IDs</ThemedText>
      <ThemedText style={styles.sub} lightColor={colors.textMuted} darkColor={colors.textMuted}>User ID: {shortId(ids.userId)}</ThemedText>
      <ThemedText style={styles.sub} lightColor={colors.textMuted} darkColor={colors.textMuted}>Device ID: {shortId(ids.deviceId)}</ThemedText>
      {ids.registrationId != null ? (
        <ThemedText style={styles.sub} lightColor={colors.textMuted} darkColor={colors.textMuted}>Registration ID: {String(ids.registrationId)}</ThemedText>
      ) : null}
    </View>
  );
}

export function AdvancedSection({ items, onToggle }: Props) {
  const colors = useColors();
  const router = useRouter();
  const { sealedSenderService } = useAppServices();
  const params = useLocalSearchParams<{ openAdvanced?: string }>();
  const requestedOpen = params.openAdvanced === "1";
  const [open, setOpen] = useState(requestedOpen);
  const [seenRequest, setSeenRequest] = useState(requestedOpen);
  if (requestedOpen && !seenRequest) {
    setSeenRequest(true);
    setOpen(true);
  }
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const localBackup = items["intranet-local-backup-only"];
  const serverId = activeProfile().id;

  const cancelOldLinks = async () => {
    if (!sealedSenderService || busy) return;
    setBusy(true);
    setNotice(null);
    try {
      await sealedSenderService.rotateDeliveryAccessKey();
      setNotice("Old invite links no longer work. Your contacts get the new code automatically.");
    } catch (e) {
      setNotice(friendlyErrorMessage(e, "Could not cancel old invite links. Try again.", "advanced-cancel-invite-links"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <SettingsSection section={{ id: "advanced", title: "Advanced", items: [] }}>
      <ScalePressable
        testID="settings-advanced-toggle"
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen((v) => !v)}
        style={[styles.header, { backgroundColor: colors.surfaceElevated, borderColor: colors.surfaceBorder }]}
        contentStyle={styles.headerContent}
      >
        <View style={styles.headerCopy}>
          <ThemedText type="defaultSemiBold">Advanced settings</ThemedText>
          <ThemedText style={[styles.sub, { color: colors.textMuted }]} lightColor={colors.textMuted} darkColor={colors.textMuted}>
            Technical options most people never need. Safe defaults already apply.
          </ThemedText>
        </View>
        <ThemedText style={{ color: colors.tint }}>{open ? "Hide" : "Show"}</ThemedText>
      </ScalePressable>

      {open ? (
        <View testID="settings-advanced-content" style={styles.content}>
          <FederationStatusCard />

          <View style={[styles.card, { backgroundColor: colors.surfaceElevated, borderColor: colors.surfaceBorder }]}>
            <ThemedText type="defaultSemiBold">Invite links</ThemedText>
            <ThemedText style={[styles.sub, { color: colors.textMuted }]} lightColor={colors.textMuted} darkColor={colors.textMuted}>
              Make QR codes and invite links you shared before stop working.
            </ThemedText>
            <ScalePressable
              testID="settings-sealed-rotate-key"
              accessibilityRole="button"
              disabled={busy || !(sealedSenderService?.isConfigured() ?? false)}
              onPress={() => void cancelOldLinks()}
              style={[styles.action, { borderColor: colors.surfaceBorder, opacity: busy || !(sealedSenderService?.isConfigured() ?? false) ? 0.5 : 1 }]}
              contentStyle={styles.actionContent}
            >
              <ThemedText type="defaultSemiBold">Cancel old invite links</ThemedText>
            </ScalePressable>
            {notice ? (
              <ThemedText testID="settings-sealed-notice" style={styles.sub} lightColor={colors.textSecondary} darkColor={colors.textSecondary}>
                {notice}
              </ThemedText>
            ) : null}
          </View>

          <LinkRow
            label="Rules for adding and removing devices"
            testID="settings-advanced-device-rules"
            onPress={() => router.push("/device-policy" as Href)}
          />
          <LinkRow
            label="Replace account key"
            testID="settings-advanced-rotate-account-key"
            onPress={() => router.push("/devices?advancedAction=rotate-usk" as Href)}
          />
          <WhatsThis
            testID="settings-advanced-account-key-help"
            text="The account key protects your device names and verified contacts. Replacing it needs your 24 recovery words. Your recovery code itself does not change."
          />
          <LinkRow
            label="Replace this phone's security key"
            testID="settings-advanced-rotate-device-key"
            onPress={() => router.push("/devices?advancedAction=rotate-key" as Href)}
          />
          <LinkRow
            label="Server security details"
            testID="settings-advanced-server-details"
            onPress={() => router.push(("/server-detail?id=" + encodeURIComponent(serverId) + "&advanced=1") as Href)}
          />

          <MeshCard part="advanced" />

          {localBackup ? <SettingsRows items={[localBackup]} onToggle={onToggle} /> : null}

          <AccountIds />
        </View>
      ) : null}
    </SettingsSection>
  );
}

const styles = StyleSheet.create({
  header: { borderWidth: 1, borderRadius: 18, padding: 16 },
  headerContent: { flexDirection: "row", alignItems: "center", gap: 12 },
  headerCopy: { flex: 1, minWidth: 0, gap: 2 },
  sub: { fontSize: 13, lineHeight: 18 },
  content: { gap: 12 },
  card: { borderWidth: 1, borderRadius: 18, padding: 14, gap: 8 },
  row: { borderWidth: 1, borderRadius: 18, paddingHorizontal: 16, paddingVertical: 14 },
  rowContent: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12 },
  rowLabel: { flexShrink: 1, minWidth: 0 },
  action: { borderWidth: 1, borderRadius: 10, paddingVertical: 9, paddingHorizontal: 12 },
  actionContent: { alignItems: "center", justifyContent: "center" },
});
