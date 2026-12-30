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

import { t } from "@/lib/i18n";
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
      <ThemedText type="defaultSemiBold">{t("advanced.accountIds")}</ThemedText>
      <ThemedText style={styles.sub} lightColor={colors.textMuted} darkColor={colors.textMuted}>{t("advanced.userId")} {shortId(ids.userId)}</ThemedText>
      <ThemedText style={styles.sub} lightColor={colors.textMuted} darkColor={colors.textMuted}>{t("advanced.deviceId")} {shortId(ids.deviceId)}</ThemedText>
      {ids.registrationId != null ? (
        <ThemedText style={styles.sub} lightColor={colors.textMuted} darkColor={colors.textMuted}>{t("advanced.registrationId")} {String(ids.registrationId)}</ThemedText>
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
      setNotice(t("advanced.cancelled"));
    } catch (e) {
      setNotice(friendlyErrorMessage(e, t("advanced.cancelFailed"), "advanced-cancel-invite-links"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <SettingsSection section={{ id: "advanced", title: t("advanced.title"), items: [] }}>
      <ScalePressable
        testID="settings-advanced-toggle"
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen((v) => !v)}
        style={[styles.header, { backgroundColor: colors.surfaceElevated, borderColor: colors.surfaceBorder }]}
        contentStyle={styles.headerContent}
      >
        <View style={styles.headerCopy}>
          <ThemedText type="defaultSemiBold">{t("advanced.heading")}</ThemedText>
          <ThemedText style={[styles.sub, { color: colors.textMuted }]} lightColor={colors.textMuted} darkColor={colors.textMuted}>
            {t("advanced.subtitle")}
          </ThemedText>
        </View>
        <ThemedText style={{ color: colors.tint }}>{open ? t("advanced.hide") : t("advanced.show")}</ThemedText>
      </ScalePressable>

      {open ? (
        <View testID="settings-advanced-content" style={styles.content}>
          <FederationStatusCard />

          <View style={[styles.card, { backgroundColor: colors.surfaceElevated, borderColor: colors.surfaceBorder }]}>
            <ThemedText type="defaultSemiBold">{t("advanced.inviteLinks")}</ThemedText>
            <ThemedText style={[styles.sub, { color: colors.textMuted }]} lightColor={colors.textMuted} darkColor={colors.textMuted}>
              {t("advanced.inviteLinksBody")}
            </ThemedText>
            <ScalePressable
              testID="settings-sealed-rotate-key"
              accessibilityRole="button"
              disabled={busy || !(sealedSenderService?.isConfigured() ?? false)}
              onPress={() => void cancelOldLinks()}
              style={[styles.action, { borderColor: colors.surfaceBorder, opacity: busy || !(sealedSenderService?.isConfigured() ?? false) ? 0.5 : 1 }]}
              contentStyle={styles.actionContent}
            >
              <ThemedText type="defaultSemiBold">{t("advanced.cancelOldLinks")}</ThemedText>
            </ScalePressable>
            {notice ? (
              <ThemedText testID="settings-sealed-notice" style={styles.sub} lightColor={colors.textSecondary} darkColor={colors.textSecondary}>
                {notice}
              </ThemedText>
            ) : null}
          </View>

          <LinkRow
            label={t("nav.devicePolicy")}
            testID="settings-advanced-device-rules"
            onPress={() => router.push("/device-policy" as Href)}
          />
          <LinkRow
            label={t("advanced.replaceAccountKey")}
            testID="settings-advanced-rotate-account-key"
            onPress={() => router.push("/devices?advancedAction=rotate-usk" as Href)}
          />
          <WhatsThis
            testID="settings-advanced-account-key-help"
            text={t("advanced.accountKeyHelp")}
          />
          <LinkRow
            label={t("advanced.replaceSecurityKey")}
            testID="settings-advanced-rotate-device-key"
            onPress={() => router.push("/devices?advancedAction=rotate-key" as Href)}
          />
          <LinkRow
            label={t("advanced.serverSecurityDetails")}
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
