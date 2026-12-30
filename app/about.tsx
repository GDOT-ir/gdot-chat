import MaterialIcons from "@expo/vector-icons/MaterialIcons";
import Constants from "expo-constants";
import { useLocalSearchParams } from "expo-router";
import React, { useMemo, useState } from "react";
import { Alert, Linking, Platform, ScrollView, StyleSheet, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

import { LegalDocumentModal } from "@/components/legal/legal-document-modal";
import { OpenSourceLicensesModal } from "@/components/legal/open-source-licenses-modal";
import { ThemedText } from "@/components/themed-text";
import { ScalePressable } from "@/components/ui/scale-pressable";
import { CLIENT_VERSION, CLIENT_VERSION_CODE } from "@/lib/config";
import {
  PRIVACY_POLICY,
  PRIVACY_POLICY_URL,
  SUPPORT_CONTACT,
  TERMS_OF_USE,
  TERMS_OF_USE_URL,
  resolveSupportUrl,
  validateHttpsUrl,
  type LegalDocument,
  type OpenSourceLicenseEntry,
} from "@/lib/legal";
import licensesData from "@/lib/legal/licenses.json";
import { useColors } from "@/stores/theme-store";

const LICENSE_ENTRIES: OpenSourceLicenseEntry[] = licensesData.entries as OpenSourceLicenseEntry[];

function resolveBuildLabel(): string {
  const expoCfg = Constants.expoConfig;
  const version = expoCfg?.version ?? CLIENT_VERSION;
  const build = Platform.OS === "ios"
    ? (expoCfg?.ios?.buildNumber ?? String(CLIENT_VERSION_CODE))
    : String(expoCfg?.android?.versionCode ?? CLIENT_VERSION_CODE);
  return version + " (build " + build + ")";
}

export default function AboutScreen() {
  const colors = useColors();
  const { doc } = useLocalSearchParams<{ doc?: string }>();
  const [activeDoc, setActiveDoc] = useState<LegalDocument | null>(() => {
    if (doc === "privacy") return PRIVACY_POLICY;
    if (doc === "terms") return TERMS_OF_USE;
    return null;
  });
  const [licensesVisible, setLicensesVisible] = useState(doc === "licenses");

  const buildLabel = useMemo(() => resolveBuildLabel(), []);
  const supportHref = resolveSupportUrl(SUPPORT_CONTACT);
  const activeWebUrl =
    activeDoc?.id === "privacy"
      ? validateHttpsUrl(PRIVACY_POLICY_URL)
      : activeDoc?.id === "terms"
        ? validateHttpsUrl(TERMS_OF_USE_URL)
        : null;

  const openSupport = () => {
    if (!supportHref) return;
    void Linking.openURL(supportHref).catch(() => {
      Alert.alert("Could not open link", "Open this address in your browser: " + supportHref);
    });
  };

  return (
    <SafeAreaView style={[styles.safeArea, { backgroundColor: colors.background }]} edges={["bottom"]}>
      <ScrollView contentContainerStyle={styles.content} testID="about-screen">
        <View
          style={[
            styles.card,
            { backgroundColor: colors.surfaceElevated, borderColor: colors.surfaceBorder },
          ]}
        >
          <ThemedText type="subtitle">GDOT Chat</ThemedText>
          <ThemedText
            testID="about-version"
            lightColor={colors.textMuted}
            darkColor={colors.textMuted}
            style={styles.versionText}
          >
            {"Version " + buildLabel}
          </ThemedText>
        </View>

        <View
          style={[
            styles.card,
            styles.groupCard,
            { backgroundColor: colors.surfaceElevated, borderColor: colors.surfaceBorder },
          ]}
        >
          <ScalePressable
            testID="about-privacy-row"
            accessibilityRole="button"
            accessibilityLabel="Privacy Policy"
            onPress={() => setActiveDoc(PRIVACY_POLICY)}
            style={[styles.row, { borderBottomColor: colors.surfaceBorder, borderBottomWidth: StyleSheet.hairlineWidth }]}
            contentStyle={{ flexDirection: "row", alignItems: "center", gap: 12 }}
          >
            <MaterialIcons name="privacy-tip" size={22} color={colors.tint} />
            <View style={styles.rowCopy}>
              <ThemedText type="defaultSemiBold">Privacy Policy</ThemedText>
              <ThemedText lightColor={colors.textMuted} darkColor={colors.textMuted} style={styles.rowSub}>
                {"v" + PRIVACY_POLICY.version + " · Effective " + PRIVACY_POLICY.effectiveDate}
              </ThemedText>
            </View>
            <MaterialIcons name="chevron-right" size={22} color={colors.textMuted} />
          </ScalePressable>

          <ScalePressable
            testID="about-terms-row"
            accessibilityRole="button"
            accessibilityLabel="Terms of Use"
            onPress={() => setActiveDoc(TERMS_OF_USE)}
            style={[styles.row, { borderBottomColor: colors.surfaceBorder, borderBottomWidth: StyleSheet.hairlineWidth }]}
            contentStyle={{ flexDirection: "row", alignItems: "center", gap: 12 }}
          >
            <MaterialIcons name="description" size={22} color={colors.tint} />
            <View style={styles.rowCopy}>
              <ThemedText type="defaultSemiBold">Terms of Use</ThemedText>
              <ThemedText lightColor={colors.textMuted} darkColor={colors.textMuted} style={styles.rowSub}>
                {"v" + TERMS_OF_USE.version + " · Effective " + TERMS_OF_USE.effectiveDate}
              </ThemedText>
            </View>
            <MaterialIcons name="chevron-right" size={22} color={colors.textMuted} />
          </ScalePressable>

          <ScalePressable
            testID="about-licenses-row"
            accessibilityRole="button"
            accessibilityLabel="Open-source licenses"
            onPress={() => setLicensesVisible(true)}
            style={styles.row}
            contentStyle={{ flexDirection: "row", alignItems: "center", gap: 12 }}
          >
            <MaterialIcons name="code" size={22} color={colors.tint} />
            <View style={styles.rowCopy}>
              <ThemedText type="defaultSemiBold">Open-source licenses</ThemedText>
              <ThemedText lightColor={colors.textMuted} darkColor={colors.textMuted} style={styles.rowSub}>
                {LICENSE_ENTRIES.length + " open-source parts used by the app"}
              </ThemedText>
            </View>
            <MaterialIcons name="chevron-right" size={22} color={colors.textMuted} />
          </ScalePressable>
        </View>

        <View
          style={[
            styles.card,
            { backgroundColor: colors.surfaceElevated, borderColor: colors.surfaceBorder },
          ]}
        >
          <ThemedText type="defaultSemiBold" style={styles.supportHeading}>
            Support
          </ThemedText>
          {supportHref ? (
            <ScalePressable
              testID="about-support-link"
              accessibilityRole="link"
              accessibilityLabel={"Open support on " + SUPPORT_CONTACT.label}
              onPress={openSupport}
              style={styles.supportRow}
              contentStyle={{ flexDirection: "row", alignItems: "center", gap: 12 }}
            >
              <MaterialIcons name="support-agent" size={22} color={colors.tint} />
              <View style={styles.rowCopy}>
                <ThemedText style={[styles.supportLabel, { color: colors.tint }]}>
                  {SUPPORT_CONTACT.label}
                </ThemedText>
                <ThemedText
                  lightColor={colors.textMuted}
                  darkColor={colors.textMuted}
                  style={styles.rowSub}
                  selectable
                >
                  {supportHref}
                </ThemedText>
              </View>
              <MaterialIcons name="open-in-new" size={18} color={colors.textMuted} />
            </ScalePressable>
          ) : null}
        </View>
      </ScrollView>

      <LegalDocumentModal
        visible={activeDoc !== null}
        document={activeDoc}
        webUrl={activeWebUrl}
        onClose={() => setActiveDoc(null)}
      />
      <OpenSourceLicensesModal
        visible={licensesVisible}
        entries={LICENSE_ENTRIES}
        onClose={() => setLicensesVisible(false)}
      />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safeArea: { flex: 1 },
  content: { padding: 18, gap: 16, paddingBottom: 40 },
  card: { borderRadius: 18, borderWidth: 1, padding: 16, gap: 6 },
  groupCard: { paddingVertical: 4, gap: 0 },
  versionText: { fontSize: 13 },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingVertical: 14,
  },
  rowCopy: { flex: 1, minWidth: 0, gap: 2 },
  rowSub: { fontSize: 12 },
  supportHeading: { marginBottom: 4 },
  supportRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingVertical: 4,
  },
  supportLabel: { fontSize: 15, fontWeight: "600" },
});
