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

export type IdentityBannerText = { title: string; body: string; blocking: boolean };

/** What to tell the user about one contact (null = nothing to show). */
export function identityBannerText(name: string, alerts: IdentityAlert[], mikChanged: boolean, context: "chat" | "group" = "chat"): IdentityBannerText | null {
  if (mikChanged) {
    return {
      title: "Identity changed",
      body:
        context === "chat"
          ? `${name}'s identity changed. Sending is blocked until you check their safety number and accept the new identity.`
          : `${name}'s identity changed. They won't get your group messages until you check their safety number and accept it.`,
      blocking: true,
    };
  }
  if (alerts.length === 0) return null;
  const kinds = new Set(alerts.map((a) => a.kind));
  const added = alerts.filter((a) => a.kind === "contact_device_added").length;
  const removed = alerts.filter((a) => a.kind === "contact_device_removed").length;
  const parts: string[] = [];
  if (added) parts.push(added === 1 ? `${name} added a new device.` : `${name} added ${added} new devices.`);
  if (removed) parts.push(removed === 1 ? `${name} removed a device.` : `${name} removed ${removed} devices.`);
  const policyAlerts = alerts.filter((a) => a.kind === "contact_policy_changed");
  if (policyAlerts.length) {
    parts.push(policyAlerts.some((a) => a.severity === "warning") ? `${name} made it easier to add or remove their devices.` : `${name} made adding or removing their devices stricter.`);
  }
  if (kinds.has("contact_chain_invalid")) parts.push(`${name}'s device list could not be verified. Their last verified devices are still used.`);
  if (kinds.has("unknown_sender_device")) parts.push(`A message from a device ${name} doesn't have was blocked.`);
  if (kinds.has("backup_identity_conflict")) parts.push(`${name}'s identity on this phone is different from the one in your restored backup. Check their safety number with them.`);
  if (kinds.has("backup_verify_again")) parts.push(`You had verified ${name} before. After restoring a backup, verify their safety number again.`);
  if (kinds.has("kt_inclusion_failed")) parts.push(`${name}'s device list is missing from the transparency log and was not used.`);
  if (parts.length === 0) return null;
  if (added && !kinds.has("contact_chain_invalid")) parts.push("If you didn't expect this, check the safety number with them.");
  const critical = alerts.some((a) => a.severity === "critical");
  const onlyBackup = [...kinds].every((k) => k === "backup_identity_conflict" || k === "backup_verify_again");
  if (onlyBackup) {
    return { title: kinds.has("backup_identity_conflict") ? "Identity differs from your backup" : "Verify this contact again", body: parts.join(" "), blocking: false };
  }
  return { title: critical ? "Check this contact's devices" : "Contact's devices changed", body: parts.join(" "), blocking: false };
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
          <ThemedText style={styles.primaryText}>{text.blocking ? "Check safety number" : "Review"}</ThemedText>
        </ScalePressable>
        {!text.blocking && props.onDismiss ? (
          <ScalePressable testID="identity-alert-dismiss" accessibilityRole="button" onPress={props.onDismiss} style={styles.button}>
            <ThemedText style={styles.buttonText}>OK</ThemedText>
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
