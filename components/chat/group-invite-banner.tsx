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
          : "You were added to this group by an unaccepted sender. Notifications and replies stay paused until you accept."}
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
      <View style={styles.actions}>
        <ScalePressable
          testID="group-invite-accept"
          accessibilityRole="button"
          accessibilityLabel="Accept group invite"
          disabled={busy}
          onPress={onAccept}
          style={[styles.button, { backgroundColor: colors.primary }]}
        >
          <ThemedText
            style={[styles.buttonText, { color: colors.onPrimary }]}
            lightColor={colors.onPrimary}
            darkColor={colors.onPrimary}
          >
            {busy ? "Working..." : "Accept"}
          </ThemedText>
        </ScalePressable>
        <ScalePressable
          testID="group-invite-leave"
          accessibilityRole="button"
          accessibilityLabel="Leave group"
          disabled={busy}
          onPress={onLeave}
          style={[
            styles.button,
            styles.outlineButton,
            { borderColor: colors.surfaceBorder, backgroundColor: colors.surfaceElevated },
          ]}
        >
          <ThemedText
            style={[styles.buttonText, { color: colors.text }]}
            lightColor={colors.text}
            darkColor={colors.text}
          >
            Leave
          </ThemedText>
        </ScalePressable>
        <ScalePressable
          testID="group-invite-leave-block"
          accessibilityRole="button"
          accessibilityLabel="Leave and block adder"
          disabled={busy || !invitedByUserId}
          onPress={onLeaveAndBlock}
          style={[
            styles.button,
            styles.outlineButton,
            { borderColor: colors.error, backgroundColor: colors.errorSurface },
          ]}
        >
          <ThemedText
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
  actions: { flexDirection: "row", flexWrap: "wrap", gap: 8, marginTop: 4 },
  button: {
    paddingVertical: 9,
    paddingHorizontal: 14,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  outlineButton: { borderWidth: 1 },
  buttonText: { fontSize: 13, fontWeight: "700" },
});
