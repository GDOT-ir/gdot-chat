/**
 * Step 9 banners in ChatRoom / GroupRoom: a contact's devices changed, their device list could not
 * be verified, or their identity (MIK) changed. "Review" opens the safety-number screen; "OK"
 * acknowledges (which, in strict mode, also lets the new device receive messages).
 */
import type { AppColorScheme } from "@/constants/theme";
import { useColors } from "@/stores/theme-store";
import React, { useMemo } from "react";
import { StyleSheet, View } from "react-native";

import { ThemedText } from "@/components/themed-text";
import { ScalePressable } from "@/components/ui/scale-pressable";
import type { IdentityAlert } from "@/lib/identity/identity-alerts";

import { t } from "@/lib/i18n";
export type IdentityBannerText = { title: string; body: string; blocking: boolean };

/** What to tell the user about one contact (null = nothing to show). */
export function identityBannerText(name: string, alerts: IdentityAlert[], mikChanged: boolean, context: "chat" | "group" = "chat"): IdentityBannerText | null {
  if (mikChanged) {
    return {
      title: t("identityAlerts.identityChanged"),
      body:
        context === "chat"
          ? t("identityAlerts.changedChat", { name: name })
          : t("identityAlerts.changedGroup", { name: name }),
      blocking: true,
    };
  }
  if (alerts.length === 0) return null;
  const kinds = new Set(alerts.map((a) => a.kind));
  const added = alerts.filter((a) => a.kind === "contact_device_added").length;
  const removed = alerts.filter((a) => a.kind === "contact_device_removed").length;
  const parts: string[] = [];
  if (added) parts.push(added === 1 ? t("identityAlerts.addedOne", { name: name }) : t("identityAlerts.addedMany", { name: name, count: added }));
  if (removed) parts.push(removed === 1 ? t("identityAlerts.removedOne", { name: name }) : t("identityAlerts.removedMany", { name: name, count: removed }));
  const policyAlerts = alerts.filter((a) => a.kind === "contact_policy_changed");
  if (policyAlerts.length) {
    parts.push(policyAlerts.some((a) => a.severity === "warning") ? t("identityAlerts.policyLooser", { name: name }) : t("identityAlerts.policyStricter", { name: name }));
  }
  if (kinds.has("contact_chain_invalid")) parts.push(t("identityAlerts.chainInvalid", { name: name }));
  if (kinds.has("unknown_sender_device")) parts.push(t("identityAlerts.unknownDevice", { name: name }));
  if (kinds.has("backup_identity_conflict")) parts.push(t("identityAlerts.backupConflict", { name: name }));
  if (kinds.has("backup_verify_again")) parts.push(t("identityAlerts.verifyAgain", { name: name }));
  if (kinds.has("kt_inclusion_failed")) parts.push(t("identityAlerts.ktMissing", { name: name }));
  if (parts.length === 0) return null;
  if (added && !kinds.has("contact_chain_invalid")) parts.push(t("identityAlerts.checkIfUnexpected"));
  const critical = alerts.some((a) => a.severity === "critical");
  const onlyBackup = [...kinds].every((k) => k === "backup_identity_conflict" || k === "backup_verify_again");
  if (onlyBackup) {
    return { title: kinds.has("backup_identity_conflict") ? t("identityAlerts.titleBackupConflict") : t("identityAlerts.titleVerifyAgain"), body: parts.join(" "), blocking: false };
  }
  return { title: critical ? t("identityAlerts.titleCheckDevices") : t("identityAlerts.titleDevicesChanged"), body: parts.join(" "), blocking: false };
}

export function IdentityAlertBanner(props: {
  text: IdentityBannerText;
  onReview: () => void;
  /** Hidden for blocking banners (accepting happens on the safety-number screen). */
  onDismiss?: () => void;
  testID?: string;
}) {
  const colors = useColors();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const { text } = props;
  return (
    <View testID={props.testID ?? "identity-alert-banner"} style={[styles.banner, text.blocking ? styles.blocking : styles.info]}>
      <ThemedText style={styles.title}>{text.title}</ThemedText>
      <ThemedText style={styles.body}>{text.body}</ThemedText>
      <View style={styles.row}>
        <ScalePressable testID="identity-alert-review" accessibilityRole="button" onPress={props.onReview} style={[styles.button, styles.primary]}>
          <ThemedText style={styles.primaryText}>{text.blocking ? t("identityAlerts.checkSafetyNumber") : t("common.review")}</ThemedText>
        </ScalePressable>
        {!text.blocking && props.onDismiss ? (
          <ScalePressable testID="identity-alert-dismiss" accessibilityRole="button" onPress={props.onDismiss} style={styles.button}>
            <ThemedText style={styles.buttonText}>{t("common.ok")}</ThemedText>
          </ScalePressable>
        ) : null}
      </View>
    </View>
  );
}

const createStyles = (colors: AppColorScheme) => StyleSheet.create({
  banner: { marginHorizontal: 12, marginBottom: 8, padding: 12, borderRadius: 12, gap: 8, borderWidth: 1 },
  info: { backgroundColor: colors.warningSurface, borderColor: colors.warning },
  blocking: { backgroundColor: colors.errorSurface, borderColor: colors.error },
  title: { fontWeight: "600" },
  body: { opacity: 0.9, lineHeight: 20 },
  row: { flexDirection: "row", gap: 8, flexWrap: "wrap" },
  button: { paddingHorizontal: 12, paddingVertical: 8, borderRadius: 8, backgroundColor: colors.overlaySubtle },
  buttonText: { fontWeight: "600" },
  primary: { backgroundColor: colors.tint },
  primaryText: { color: colors.onTint, fontWeight: "600" },
});
