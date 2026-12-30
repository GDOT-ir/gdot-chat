import MaterialIcons from "@expo/vector-icons/MaterialIcons";
import { FlashList } from "@shopify/flash-list";
import React from "react";
import { Modal, StyleSheet, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

import { ThemedText } from "@/components/themed-text";
import { ScalePressable } from "@/components/ui/scale-pressable";
import type { OpenSourceLicenseEntry } from "@/lib/legal";
import { useColors } from "@/stores/theme-store";

import { t } from "@/lib/i18n";
export type OpenSourceLicensesModalProps = {
  visible: boolean;
  entries: OpenSourceLicenseEntry[];
  onClose: () => void;
};

export function OpenSourceLicensesModal({ visible, entries, onClose }: OpenSourceLicensesModalProps) {
  const colors = useColors();

  return (
    <Modal visible={visible} animationType="slide" onRequestClose={onClose}>
      <SafeAreaView style={[styles.safeArea, { backgroundColor: colors.background }]}>
        <View
          style={[
            styles.header,
            { borderBottomColor: colors.surfaceBorder, backgroundColor: colors.surfaceElevated },
          ]}
        >
          <View style={styles.headerCopy}>
            <ThemedText type="subtitle" testID="licenses-modal-title">
              {t("about.licenses")}
            </ThemedText>
            <ThemedText lightColor={colors.textMuted} darkColor={colors.textMuted} style={styles.meta}>
              {t("about.openSourceCount", { count: entries.length })}
            </ThemedText>
          </View>
          <ScalePressable
            testID="licenses-modal-close"
            accessibilityRole="button"
            accessibilityLabel={t("common.close")}
            onPress={onClose}
            style={[
              styles.closeButton,
              { backgroundColor: colors.surface, borderColor: colors.surfaceBorder },
            ]}
            contentStyle={{ alignItems: "center", justifyContent: "center" }}
          >
            <MaterialIcons name="close" size={22} color={colors.text} />
          </ScalePressable>
        </View>

        <FlashList
          testID="licenses-list"
          style={styles.list}
          contentContainerStyle={styles.listContent}
          data={entries}
          keyExtractor={(item) => item.source + ":" + item.name + "@" + item.version}
          renderItem={({ item }) => (
            <View
              style={[
                styles.row,
                { backgroundColor: colors.surfaceElevated, borderColor: colors.surfaceBorder },
              ]}
            >
              <View style={styles.rowTop}>
                <ThemedText type="defaultSemiBold" style={styles.name}>
                  {item.name}
                </ThemedText>
                <ThemedText
                  lightColor={colors.textMuted}
                  darkColor={colors.textMuted}
                  style={styles.version}
                >
                  {"v" + item.version}
                </ThemedText>
              </View>
              <ThemedText style={[styles.license, { color: colors.tint }]}>
                {item.license + (item.source === "native" ? t("licenses.native") : "")}
              </ThemedText>
              {item.notice ? (
                <ThemedText
                  lightColor={colors.textMuted}
                  darkColor={colors.textMuted}
                  style={styles.notice}
                >
                  {item.notice}
                </ThemedText>
              ) : null}
            </View>
          )}
        />
      </SafeAreaView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  safeArea: { flex: 1 },
  header: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingHorizontal: 18,
    paddingVertical: 14,
    borderBottomWidth: 1,
  },
  headerCopy: { flex: 1, minWidth: 0, gap: 2 },
  meta: { fontSize: 12 },
  closeButton: {
    width: 40,
    height: 40,
    borderRadius: 12,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  list: { flex: 1 },
  listContent: { paddingHorizontal: 18, paddingVertical: 14 },
  row: {
    borderWidth: 1,
    borderRadius: 12,
    padding: 12,
    gap: 4,
    marginBottom: 10,
  },
  rowTop: { flexDirection: "row", alignItems: "baseline", justifyContent: "space-between", gap: 8 },
  name: { flex: 1, fontSize: 14 },
  version: { fontSize: 12 },
  license: { fontSize: 12, fontWeight: "600" },
  notice: { fontSize: 12, lineHeight: 17 },
});
