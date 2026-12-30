import MaterialIcons from "@expo/vector-icons/MaterialIcons";
import React from "react";
import { Alert, Linking, Modal, ScrollView, StyleSheet, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

import { ThemedText } from "@/components/themed-text";
import { ScalePressable } from "@/components/ui/scale-pressable";
import { validateHttpsUrl, type LegalDocument } from "@/lib/legal";
import { useColors } from "@/stores/theme-store";

import { t } from "@/lib/i18n";
export type LegalDocumentModalProps = {
  visible: boolean;
  document: LegalDocument | null;
  webUrl?: string | null;
  onClose: () => void;
};

export function LegalDocumentModal({ visible, document, webUrl, onClose }: LegalDocumentModalProps) {
  const colors = useColors();
  const safeWebUrl = validateHttpsUrl(webUrl);

  const openWebVersion = () => {
    if (!safeWebUrl) return;
    void Linking.openURL(safeWebUrl).catch(() => {
      Alert.alert(t("common.couldNotOpenLink"), t("about.openInBrowser", { url: safeWebUrl }));
    });
  };

  return (
    <Modal visible={visible && document !== null} animationType="slide" onRequestClose={onClose}>
      <SafeAreaView style={[styles.safeArea, { backgroundColor: colors.background }]}>
        <View
          style={[
            styles.header,
            { borderBottomColor: colors.surfaceBorder, backgroundColor: colors.surfaceElevated },
          ]}
        >
          <View style={styles.headerCopy}>
            <ThemedText type="subtitle" testID="legal-modal-title">
              {document?.title ?? ""}
            </ThemedText>
            {document ? (
              <ThemedText
                lightColor={colors.textMuted}
                darkColor={colors.textMuted}
                style={styles.meta}
                testID="legal-modal-meta"
              >
                {t("legal.versionEffectiveLong", { version: document.version, date: document.effectiveDate })}
              </ThemedText>
            ) : null}
          </View>
          <ScalePressable
            testID="legal-modal-close"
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

        {document ? (
          <ScrollView contentContainerStyle={styles.content} testID="legal-modal-scroll">
            {document.isDraft ? (
              <View
                testID="legal-modal-draft-notice"
                style={[
                  styles.noticeBox,
                  { backgroundColor: colors.surfaceElevated, borderColor: colors.surfaceBorder },
                ]}
              >
                <ThemedText lightColor={colors.textMuted} darkColor={colors.textMuted} style={styles.noticeText}>
                  {t("legal.draft")}
                </ThemedText>
              </View>
            ) : null}

            <ThemedText style={styles.summary}>{document.summary}</ThemedText>

            {safeWebUrl ? (
              <ScalePressable
                testID="legal-modal-open-web"
                accessibilityRole="link"
                accessibilityLabel={t("legal.openWeb")}
                onPress={openWebVersion}
                style={[
                  styles.webButton,
                  { backgroundColor: colors.surfaceElevated, borderColor: colors.surfaceBorder },
                ]}
                contentStyle={{ flexDirection: "row", alignItems: "center", gap: 8 }}
              >
                <MaterialIcons name="open-in-new" size={18} color={colors.tint} />
                <ThemedText style={[styles.webButtonText, { color: colors.tint }]}>
                  {t("legal.openWeb")}
                </ThemedText>
              </ScalePressable>
            ) : null}

            {document.sections.map((section) => (
              <View key={section.id} style={styles.section}>
                <ThemedText type="defaultSemiBold" style={styles.heading}>
                  {section.heading}
                </ThemedText>
                {section.paragraphs.map((p, idx) => (
                  <ThemedText key={section.id + "-" + idx} style={styles.paragraph} selectable>
                    {p}
                  </ThemedText>
                ))}
              </View>
            ))}
          </ScrollView>
        ) : null}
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
  content: {
    paddingHorizontal: 18,
    paddingTop: 16,
    paddingBottom: 40,
    gap: 14,
  },
  noticeBox: {
    borderRadius: 12,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  noticeText: { fontSize: 13, lineHeight: 18 },
  summary: { fontSize: 15, lineHeight: 22 },
  webButton: {
    flexDirection: "row",
    alignItems: "center",
    alignSelf: "flex-start",
    gap: 8,
    borderWidth: 1,
    borderRadius: 12,
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  webButtonText: { fontSize: 14, fontWeight: "600" },
  section: { gap: 8, marginTop: 4 },
  heading: { fontSize: 16, lineHeight: 22 },
  paragraph: { fontSize: 14, lineHeight: 21 },
});
