import MaterialIcons from "@expo/vector-icons/MaterialIcons";
import React from "react";
import { Alert, Linking, StyleSheet, View } from "react-native";

import { ThemedText } from "@/components/themed-text";
import { ScalePressable } from "@/components/ui/scale-pressable";
import { operatorContactHref, sanitizeOperatorContact, validateHttpsUrl } from "@/lib/legal";
import { useColors } from "@/stores/theme-store";

import { t } from "@/lib/i18n";
export type ServerLegalLinksProps = {
  privacyPolicyUrl?: string | null;
  termsUrl?: string | null;
  operatorContact?: string | null;
  testIDPrefix?: string;
};

function openSafe(url: string) {
  void Linking.openURL(url).catch(() => {
    Alert.alert(t("common.couldNotOpenLink"), t("legal.openAddressManually", { url: url }));
  });
}

export function ServerLegalLinks({
  privacyPolicyUrl,
  termsUrl,
  operatorContact,
  testIDPrefix = "server-legal",
}: ServerLegalLinksProps) {
  const colors = useColors();
  const privacy = validateHttpsUrl(privacyPolicyUrl);
  const terms = validateHttpsUrl(termsUrl);
  const contact = sanitizeOperatorContact(operatorContact);
  const contactLink = operatorContactHref(contact);

  if (!privacy && !terms && !contact) return null;

  return (
    <View
      testID={testIDPrefix + "-card"}
      style={[
        styles.card,
        { backgroundColor: colors.surfaceElevated, borderColor: colors.surfaceBorder },
      ]}
    >
      <ThemedText type="defaultSemiBold">{t("serverLegal.title")}</ThemedText>
      {privacy ? (
        <ScalePressable
          testID={testIDPrefix + "-privacy"}
          accessibilityRole="link"
          onPress={() => openSafe(privacy)}
          style={[styles.row, { borderColor: colors.surfaceBorder }]}
          contentStyle={{ flexDirection: "row", alignItems: "center", gap: 10 }}
        >
          <MaterialIcons name="privacy-tip" size={18} color={colors.tint} />
          <ThemedText style={[styles.linkText, { color: colors.tint }]} numberOfLines={1}>
            {t("serverLegal.privacy")}
          </ThemedText>
          <MaterialIcons name="open-in-new" size={16} color={colors.textMuted} />
        </ScalePressable>
      ) : null}
      {terms ? (
        <ScalePressable
          testID={testIDPrefix + "-terms"}
          accessibilityRole="link"
          onPress={() => openSafe(terms)}
          style={[styles.row, { borderColor: colors.surfaceBorder }]}
          contentStyle={{ flexDirection: "row", alignItems: "center", gap: 10 }}
        >
          <MaterialIcons name="description" size={18} color={colors.tint} />
          <ThemedText style={[styles.linkText, { color: colors.tint }]} numberOfLines={1}>
            {t("serverLegal.terms")}
          </ThemedText>
          <MaterialIcons name="open-in-new" size={16} color={colors.textMuted} />
        </ScalePressable>
      ) : null}
      {contact ? (
        contactLink ? (
          <ScalePressable
            testID={testIDPrefix + "-contact"}
            accessibilityRole="link"
            onPress={() => openSafe(contactLink)}
            style={[styles.row, { borderColor: colors.surfaceBorder }]}
            contentStyle={{ flexDirection: "row", alignItems: "center", gap: 10 }}
          >
            <MaterialIcons name="support-agent" size={18} color={colors.tint} />
            <ThemedText style={[styles.linkText, { color: colors.tint }]} numberOfLines={2}>
              {contact}
            </ThemedText>
            <MaterialIcons name="open-in-new" size={16} color={colors.textMuted} />
          </ScalePressable>
        ) : (
          <View
            testID={testIDPrefix + "-contact"}
            style={[styles.row, { borderColor: colors.surfaceBorder }]}
          >
            <MaterialIcons name="support-agent" size={18} color={colors.textMuted} />
            <ThemedText selectable style={styles.plainText}>
              {contact}
            </ThemedText>
          </View>
        )
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  card: { borderRadius: 12, borderWidth: 1, padding: 14, gap: 10 },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingTop: 8,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  linkText: { flex: 1, fontSize: 14, fontWeight: "600" },
  plainText: { flex: 1, fontSize: 14 },
});
