/**
 * Privacy and safety: existing privacy controls gathered on one screen.
 * Cancelling old invite links stays in Settings → Advanced; this screen links there.
 */
import { type Href, useRouter } from "expo-router";
import React from "react";
import { ScrollView, StyleSheet, Switch, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

import { BlockedUsersCard } from "@/components/privacy/blocked-users-card";
import { KeyboardLearningCard } from "@/components/privacy/keyboard-learning-card";
import { OnlineStatusPrivacyCard } from "@/components/privacy/online-status-privacy-card";
import { ProfilePrivacyCard } from "@/components/privacy/profile-privacy-card";
import { SealedSenderCard } from "@/components/privacy/sealed-sender-card";
import { ThemedText } from "@/components/themed-text";
import { ScalePressable } from "@/components/ui/scale-pressable";
import { useSettingsStore } from "@/stores/settings-store";
import { useColors } from "@/stores/theme-store";

import { t } from "@/lib/i18n";
const GROUP_TOGGLE = "group-unverified-block";

export default function PrivacyScreen() {
  const colors = useColors();
  const router = useRouter();
  const toggles = useSettingsStore((s) => s.toggles);
  const setToggle = useSettingsStore((s) => s.setToggle);
  const groupOn = toggles[GROUP_TOGGLE] === true;

  return (
    <SafeAreaView style={[styles.safe, { backgroundColor: colors.background }]} edges={["bottom"]}>
      <ScrollView testID="privacy-screen" contentContainerStyle={styles.content}>
        <ThemedText type="title">{t("nav.privacy")}</ThemedText>

        <ProfilePrivacyCard />

        <OnlineStatusPrivacyCard />

        <BlockedUsersCard />

        <SealedSenderCard />

        <KeyboardLearningCard />

        <View style={[styles.card, { backgroundColor: colors.surfaceElevated, borderColor: colors.surfaceBorder }]}>
          <View style={styles.row}>
            <View style={styles.copy}>
              <ThemedText type="defaultSemiBold">{t("settings.unverifiedGroups")}</ThemedText>
              <ThemedText style={{ color: colors.textMuted }}>
                {t("settings.unverifiedGroupsSub")}
              </ThemedText>
            </View>
            <Switch
              testID="privacy-group-unverified-toggle"
              value={groupOn}
              onValueChange={(enabled) => setToggle(GROUP_TOGGLE, enabled)}
              trackColor={{ false: colors.switchTrackOff, true: colors.tintMuted }}
              thumbColor={groupOn ? colors.tint : colors.switchThumbOff}
            />
          </View>
        </View>

        <ScalePressable
          testID="privacy-cancel-invite-links"
          accessibilityRole="button"
          onPress={() => router.push("/(tabs)/settings?openAdvanced=1" as Href)}
          style={[styles.card, { backgroundColor: colors.surfaceElevated, borderColor: colors.surfaceBorder }]}
          contentStyle={styles.linkContent}
        >
          <ThemedText type="defaultSemiBold">{t("advanced.cancelOldLinks")}</ThemedText>
          <ThemedText style={{ color: colors.textMuted }}>
            {t("privacy.cancelOldLinksSub")}
          </ThemedText>
        </ScalePressable>
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1 },
  content: { padding: 16, gap: 12 },
  card: { borderWidth: 1, borderRadius: 14, padding: 14 },
  row: { flexDirection: "row", alignItems: "center", gap: 12 },
  copy: { flex: 1, minWidth: 0, gap: 4 },
  linkContent: { gap: 4 },
});
