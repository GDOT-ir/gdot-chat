import { type Href, useRouter } from "expo-router";
import { useMemo } from "react";
import {
  ActivityIndicator,
  Alert,
  Pressable,
  ScrollView,
  StyleSheet,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

import { ProfileAvatar } from "@/components/profile-avatar";
import { ProfileInfoPanel } from "@/components/profile-info-panel";
import { ProfilePrimaryActions } from "@/components/profile-primary-actions";
import { ThemedText } from "@/components/themed-text";
import { useLocalProfile } from "@/hooks/use-local-profile";
import { useColors } from "@/stores/theme-store";

import { t } from "@/lib/i18n";
export default function ProfileScreen() {
  const colors = useColors();
  const router = useRouter();
  const profile = useLocalProfile();

  const infoRows = useMemo(() => {
    const rows = [
      { label: t("register.usernamePlaceholder"), value: profile.usernameAt },
      { label: t("profile.bio"), value: profile.bio },
      { label: t("profile.phone"), value: profile.phoneE164 },
      { label: t("profile.birthday"), value: profile.birthday },
      // User ID, Device ID and Registration ID moved to Settings → Advanced (plain-language UI, B).
    ];
    rows.push(
      { label: t("profile.memberSince"), value: profile.memberSince },
      {
        label: t("chats.title"),
        value: String(profile.conversationCount),
      },
    );
    return rows;
  }, [profile]);

  if (profile.loading) {
    return (
      <SafeAreaView
        style={[styles.safeArea, { backgroundColor: colors.background }]}
      >
        <View style={styles.loading}>
          <ActivityIndicator color={colors.tint} />
        </View>
      </SafeAreaView>
    );
  }

  if (!profile.username && !profile.userId) {
    return (
      <SafeAreaView
        style={[styles.safeArea, { backgroundColor: colors.background }]}
      >
        <View style={styles.loading}>
          <ThemedText
            style={{ color: colors.textMuted, textAlign: "center" }}
            lightColor={colors.textMuted}
            darkColor={colors.textMuted}
          >
            {t("profile.locked")}
          </ThemedText>
        </View>
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView
      testID="profile-screen"
      style={[styles.safeArea, { backgroundColor: colors.background }]}
    >
      <ScrollView
        contentContainerStyle={styles.content}
        showsVerticalScrollIndicator={false}
      >
        <View style={styles.hero}>
          <ProfileAvatar size={120} initials={profile.initials} />
          <ThemedText
            type="title"
            style={[styles.displayName, { color: colors.text }]}
            lightColor={colors.text}
            darkColor={colors.text}
          >
            {profile.displayName}
          </ThemedText>
          <ThemedText
            style={[styles.handle, { color: colors.textMuted }]}
            lightColor={colors.textMuted}
            darkColor={colors.textMuted}
          >
            {profile.usernameAt}
          </ThemedText>
        </View>

        <ProfilePrimaryActions
          onSetPhoto={() =>
            Alert.alert(
              t("profile.setPhotoTitle"),
              t("profile.setPhotoBody"),
            )
          }
          onEditInfo={() => router.push("/edit-profile")}
          onSettings={() => router.push("/(tabs)/settings")}
        />

        <Pressable
          testID="profile-contact-qr-button"
          accessibilityRole="button"
          accessibilityLabel={t("profile.qrA11y")}
          onPress={() => router.push("/contact-qr" as Href)}
          style={({ pressed }) => [
            {
              paddingVertical: 12,
              paddingHorizontal: 16,
              borderRadius: 14,
              borderWidth: 1,
              borderColor: colors.surfaceBorder,
              backgroundColor: colors.surfaceElevated,
              alignItems: "center",
              opacity: pressed ? 0.88 : 1,
            },
          ]}
        >
          <ThemedText
            type="defaultSemiBold"
            style={{ color: colors.primary }}
            lightColor={colors.primary}
            darkColor={colors.primary}
          >
            {t("profile.qrButton")}
          </ThemedText>
        </Pressable>

        <ProfileInfoPanel rows={infoRows} />
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safeArea: {
    flex: 1,
  },
  loading: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 32,
  },
  content: {
    paddingHorizontal: 20,
    paddingTop: 20,
    paddingBottom: 100,
    gap: 22,
  },
  hero: {
    alignItems: "center",
    gap: 6,
  },
  displayName: {
    fontSize: 24,
    lineHeight: 30,
    textAlign: "center",
    fontWeight: "700",
    marginTop: 8,
  },
  handle: {
    fontSize: 15,
    lineHeight: 20,
  },
});
