/**
 * SEC-95: Inline consent notice shown above the 1:1 composer when a contacts-only peer
 * has no known delivery key (dk) yet. Users must explicitly confirm before a single
 * identified first message (carrying our dk so the reply can be sealed) is allowed.
 */
import React from "react";
import { StyleSheet, View } from "react-native";

import { ThemedText } from "@/components/themed-text";
import { ScalePressable } from "@/components/ui/scale-pressable";
import { FIRST_CONTACT_CONSENT_NOTICE } from "@/lib/session/sealed-sender/first-contact-consent";
import { useColors } from "@/stores/theme-store";

import { t } from "@/lib/i18n";
type Props = {
  visible: boolean;
  busy?: boolean;
  onConfirm: () => void;
};

export function FirstContactConsentBanner({ visible, busy = false, onConfirm }: Props) {
  const colors = useColors();
  if (!visible) return null;

  return (
    <View
      testID="first-contact-consent-banner"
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
        testID="first-contact-consent-text"
        style={[styles.text, { color: colors.text }]}
      >
        {FIRST_CONTACT_CONSENT_NOTICE}
      </ThemedText>
      <ScalePressable
        testID="first-contact-consent-confirm"
        accessibilityRole="button"
        accessibilityLabel={t("firstContact.confirmA11y")}
        disabled={busy}
        onPress={onConfirm}
        style={[
          styles.button,
          { backgroundColor: colors.tint, opacity: busy ? 0.6 : 1 },
        ]}
      >
        <ThemedText style={[styles.buttonText, { color: colors.onTint }]}>
          {busy ? t("firstContact.confirming") : t("firstContact.send")}
        </ThemedText>
      </ScalePressable>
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
