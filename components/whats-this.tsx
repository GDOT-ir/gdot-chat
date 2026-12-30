import React, { useState } from "react";
import { StyleSheet, View } from "react-native";

import { ThemedText } from "@/components/themed-text";
import { ScalePressable } from "@/components/ui/scale-pressable";
import { useColors } from "@/stores/theme-store";

import { t } from "@/lib/i18n";
export type WhatsThisProps = {
  /** One or two plain sentences explaining the setting. */
  text: string;
  testID?: string;
};

/** Small "What's this?" link that shows a short plain explanation under a setting. */
export function WhatsThis({ text, testID = "whats-this" }: WhatsThisProps) {
  const colors = useColors();
  const [open, setOpen] = useState(false);
  return (
    <View style={styles.wrap}>
      <ScalePressable
        testID={testID}
        accessibilityRole="button"
        accessibilityLabel={t("common.whatsThis")}
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen((v) => !v)}
        style={styles.button}
        contentStyle={styles.buttonContent}
      >
        <ThemedText style={[styles.link, { color: colors.tint }]}>{t("common.whatsThis")}</ThemedText>
      </ScalePressable>
      {open ? (
        <ThemedText
          testID={testID + "-text"}
          style={[styles.text, { color: colors.textMuted }]}
          lightColor={colors.textMuted}
          darkColor={colors.textMuted}
        >
          {text}
        </ThemedText>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { gap: 4, minWidth: 0 },
  button: { alignSelf: "flex-start", paddingVertical: 4 },
  buttonContent: { alignItems: "flex-start" },
  link: { fontSize: 13, fontWeight: "600" },
  text: { fontSize: 13, lineHeight: 18 },
});
