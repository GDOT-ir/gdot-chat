/**
 * FEAT-46 (Option A): Non-intrusive banner shown above the 1:1 composer when a peer's
 * device advertises sealedSenderSupported = false and the user has not opted in to
 * identified delivery for this conversation yet. Points to chat settings (/safety-number)
 * where the explicit opt-in toggle and metadata warning live.
 */
import React from "react";
import { StyleSheet, View } from "react-native";

import { ThemedText } from "@/components/themed-text";
import { ScalePressable } from "@/components/ui/scale-pressable";
import { useColors } from "@/stores/theme-store";

export const IDENTIFIED_DELIVERY_WARNING =
  "Message content stays end-to-end encrypted, but the server will see who is messaging whom. Only turn this on if this contact's server does not support anonymous delivery.";

export const IDENTIFIED_DELIVERY_BANNER_TEXT =
  "This contact's server does not support anonymous delivery. Messages are waiting until you allow identified delivery in chat settings.";

type Props = {
  visible: boolean;
  onOpenSettings?: () => void;
};

export function IdentifiedDeliveryBanner({ visible, onOpenSettings }: Props) {
  const colors = useColors();
  if (!visible) return null;

  return (
    <View
      testID="identified-delivery-banner"
      accessibilityRole="alert"
      style={[
        styles.banner,
        {
          backgroundColor: colors.warningSurface,
          borderColor: colors.warningBorder,
        },
      ]}
    >
      <ThemedText
        testID="identified-delivery-banner-text"
        style={[styles.text, { color: colors.text }]}
      >
        {IDENTIFIED_DELIVERY_BANNER_TEXT}
      </ThemedText>
      {onOpenSettings ? (
        <ScalePressable
          testID="identified-delivery-open-settings"
          accessibilityRole="button"
          accessibilityLabel="Open chat settings to manage identified delivery"
          onPress={onOpenSettings}
          style={[styles.button, { backgroundColor: colors.tint }]}
        >
          <ThemedText style={[styles.buttonText, { color: colors.onTint }]}>
            Open chat settings
          </ThemedText>
        </ScalePressable>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  banner: {
    borderTopWidth: 1,
    borderBottomWidth: 1,
    paddingHorizontal: 14,
    paddingVertical: 10,
    gap: 8,
  },
  text: {
    fontSize: 13,
    lineHeight: 18,
  },
  button: {
    alignSelf: "flex-start",
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 8,
  },
  buttonText: {
    fontSize: 13,
    fontWeight: "600",
  },
});
