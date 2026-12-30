import React from "react";
import { StyleSheet, View } from "react-native";

import { ThemedText } from "@/components/themed-text";
import { ScalePressable } from "@/components/ui/scale-pressable";
import { useColors } from "@/stores/theme-store";

export type GroupInviteBannerProps = {
  invitedByUserId?: string | null;
  busy?: boolean;
  error?: string | null;
  onAccept: () => void;
  onLeave: () => void;
  onLeaveAndBlock: () => void;
};

/**
 * FEAT-29 Option 3: Parity banner for pending group invites (matches 1:1 message request actions).
 * While pending: no notifications, no sender-key distribution, and composer stays hidden.
 */
export function GroupInviteBanner({
  invitedByUserId,
  busy = false,
  error,
  onAccept,
  onLeave,
  onLeaveAndBlock,
}: GroupInviteBannerProps) {
  const colors = useColors();

  return (
    <View
      testID="group-invite-banner"
      style={[
        styles.banner,
        {
          backgroundColor: colors.warningSurface,
          borderColor: colors.warningBorder,
        },
      ]}
    >
      <ThemedText
        type="defaultSemiBold"
        style={[styles.title, { color: colors.text }]}
        lightColor={colors.text}
        darkColor={colors.text}
      >
        Group invite request
      </ThemedText>
      <ThemedText
        style={[styles.body, { color: colors.textSecondary }]}
        lightColor={colors.textSecondary}
        darkColor={colors.textSecondary}
      >
        {invitedByUserId
          ? "Someone you haven't accepted added you to this group. Notifications and replies stay paused until you accept."
          : "You were added to this group by someone you haven't accepted. Notifications and replies stay paused until you accept."}
      </ThemedText>
      {error ? (
        <ThemedText
          testID="group-invite-error"
          style={[styles.error, { color: colors.error }]}
          lightColor={colors.error}
          darkColor={colors.error}
        >
          {error}
        </ThemedText>
      ) : null}
      <View testID="group-invite-actions" style={styles.actions}>
        <ScalePressable
          testID="group-invite-accept"
          contentStyle={styles.buttonContent}
          accessibilityRole="button"
          accessibilityLabel="Accept group invite"
          disabled={busy}
          onPress={onAccept}
          style={[styles.button, { backgroundColor: colors.primary, borderColor: colors.primary }]}
        >
          <ThemedText
            testID="group-invite-accept-label"
            numberOfLines={1}
            adjustsFontSizeToFit
            style={[styles.buttonText, { color: colors.onPrimary }]}
            lightColor={colors.onPrimary}
            darkColor={colors.onPrimary}
          >
            {busy ? "Working..." : "Accept"}
          </ThemedText>
        </ScalePressable>
        <ScalePressable
          testID="group-invite-leave"
          contentStyle={styles.buttonContent}
          accessibilityRole="button"
          accessibilityLabel="Leave group"
          disabled={busy}
          onPress={onLeave}
          style={[
            styles.button,
            { borderColor: colors.surfaceBorder, backgroundColor: colors.surfaceElevated },
          ]}
        >
          <ThemedText
            testID="group-invite-leave-label"
            numberOfLines={1}
            adjustsFontSizeToFit
            style={[styles.buttonText, { color: colors.text }]}
            lightColor={colors.text}
            darkColor={colors.text}
          >
            Leave
          </ThemedText>
        </ScalePressable>
        <ScalePressable
          testID="group-invite-leave-block"
          contentStyle={styles.buttonContent}
          accessibilityRole="button"
          accessibilityLabel="Leave and block adder"
          disabled={busy || !invitedByUserId}
          onPress={onLeaveAndBlock}
          style={[
            styles.button,
            { borderColor: colors.error, backgroundColor: colors.errorSurface },
          ]}
        >
          <ThemedText
            testID="group-invite-leave-block-label"
            numberOfLines={1}
            adjustsFontSizeToFit
            style={[styles.buttonText, { color: colors.error }]}
            lightColor={colors.error}
            darkColor={colors.error}
          >
            Leave &amp; block
          </ThemedText>
        </ScalePressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  banner: {
    margin: 12,
    padding: 14,
    borderRadius: 14,
    borderWidth: 1,
    gap: 8,
  },
  title: { fontSize: 15 },
  body: { fontSize: 13, lineHeight: 18 },
  error: { fontSize: 13 },
  actions: { flexDirection: "row", flexWrap: "nowrap", gap: 8, marginTop: 4 },
  button: {
    flex: 1,
    minHeight: 44,
    alignItems: "center",
    justifyContent: "center",
    paddingVertical: 11,
    paddingHorizontal: 8,
    borderRadius: 12,
    borderWidth: 1,
  },
  buttonContent: {
    alignItems: "center",
    justifyContent: "center",
  },
  buttonText: {
    fontSize: 13,
    lineHeight: 18,
    fontWeight: "700",
    textAlign: "center",
    includeFontPadding: false,
  },
});
