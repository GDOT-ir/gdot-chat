import { WhatsThis } from "@/components/whats-this";
import MaterialIcons from "@expo/vector-icons/MaterialIcons";
import { useCallback, useMemo, useState } from "react";
import { type Href, useFocusEffect, useRouter } from "expo-router";
import { createStore, useStore } from "zustand";
import { useAppServices } from "@/lib/services/app-services-context";
import type { DeviceLinkState } from "@/lib/identity/device-link-service";

import { Alert, ScrollView, StyleSheet, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

import { AccountDataCard } from "@/components/account/account-data-card";
import { AboutLegalCard } from "@/components/legal/about-legal-card";
import { BackupCard } from "@/components/backup/backup-card";
import { KtWitnessCard } from "@/components/identity/kt-witness-card";
import { MeshCard } from "@/components/mesh/mesh-card";
import { BlockedUsersCard } from "@/components/privacy/blocked-users-card";
import { GroupAddPolicyCard } from "@/components/privacy/group-add-policy-card";
import { ReadReceiptsCard } from "@/components/privacy/read-receipts-card";
import { SealedSenderCard } from "@/components/privacy/sealed-sender-card";
import { BackgroundDeliveryCard } from "@/components/push/background-delivery-card";
import { ServersCard } from "@/components/servers/servers-card";
import { CrashReportsCard } from "@/components/telemetry/crash-reports-card";
import { UpdateCard } from "@/components/updates/update-card";
import { AppLockCard } from "@/components/identity/app-lock-card";
import { ScreenTopAccent } from "@/components/screen-top-accent";
import { SecuritySummaryCard } from "@/components/security-summary-card";
import { SettingsRows, SettingsSection } from "@/components/settings-section";
import { AdvancedSection } from "@/components/settings/advanced-section";
import { SignOutConfirmModal } from "@/components/sign-out-confirm-modal";
import { StorageSummaryCard } from "@/components/storage-summary-card";
import { ThemedText } from "@/components/themed-text";
import { ThemesCard } from "@/components/profile-themes-card";
import { ScalePressable } from "@/components/ui/scale-pressable";
import {
  settingsCategories,
  settingsSections,
  type SettingsItem,
  type SettingsSection as SettingsSectionType,
} from "@/constants/profile-data";
import { useAuth } from "@/lib/providers/auth-provider";
import { LOCALE_META_BY_CODE, useI18n } from "@/lib/i18n";
import { useSettingsStore } from "@/stores/settings-store";
import { VIDEO_RECORDING_QUALITY_LABELS } from "@/lib/media/video-recording-quality";
import { AUTO_DOWNLOAD_LABELS } from "@/lib/media/auto-download-policy";
import { APP_THEMES } from "@/constants/theme";
import { useMediaStore } from "@/stores/media-store";
import { useColors, useThemeStore } from "@/stores/theme-store";

/** Used when the device list service is not available, so Settings shows no invented count. */
const missingDeviceStore = createStore<Pick<DeviceLinkState, "loaded" | "devices" | "error">>(() => ({
  loaded: false,
  devices: [],
  error: null,
}));


/** Account preferences, privacy, appearance, and storage, grouped by category. */
export default function SettingsScreen() {
  const router = useRouter();
  const { deviceLinkService } = useAppServices();
  const deviceState = useStore(deviceLinkService?.store ?? missingDeviceStore);
  useFocusEffect(
    useCallback(() => {
      void deviceLinkService?.refresh();
    }, [deviceLinkService]),
  );
  const { signOut } = useAuth();
  const colors = useColors();
  const toggles = useSettingsStore((state) => state.toggles);
  const setToggle = useSettingsStore((state) => state.setToggle);

  const items = useMemo(() => {
    const result: Record<string, SettingsItem> = {};
    for (const section of settingsSections) {
      for (const item of section.items) {
        result[item.id] = item.hasToggle
          ? {
              ...item,
              enabled:
                typeof toggles[item.id] === "boolean"
                  ? toggles[item.id]
                  : Boolean(item.enabled),
            }
          : item;
      }
    }
    return result;
  }, [toggles]);

  const handleToggle = (id: string, enabled: boolean) => {
    setToggle(id, enabled);
  };

  const [confirmVisible, setConfirmVisible] = useState(false);
  const [signingOut, setSigningOut] = useState(false);

  const handleLogoutPress = () => setConfirmVisible(true);

  const handleConfirmLogout = () => {
    setSigningOut(true);
    void signOut()
      .then((result) => {
        if (result.failures.length > 0) {
          Alert.alert(
            t("setupAgain.partialTitle"),
            t("settings.loggedOutPartial"),
          );
        }
      })
      .catch(() => {
        Alert.alert(t("common.logOut"), t("common.couldNotSignOut"));
      })
      .finally(() => {
        setSigningOut(false);
        setConfirmVisible(false);
      });
  };

  const category = (
    id: keyof typeof settingsCategories,
    ...ids: string[]
  ): SettingsSectionType => ({
    ...settingsCategories[id],
    id,
    items: ids.map((itemId) => items[itemId]),
  });

  const videoRecordingQuality = useMediaStore((s) => s.videoRecordingQuality);
  const autoDownloadPolicy = useMediaStore((s) => s.autoDownloadPolicy);
  const themeId = useThemeStore((s) => s.themeId);
  const languagePreference = useSettingsStore((s) => s.languagePreference);
  const { t } = useI18n();
  const rows = (...ids: string[]) => (
    <SettingsRows
      items={ids.map((itemId) =>
        itemId === "voice-video"
          ? { ...items[itemId], value: VIDEO_RECORDING_QUALITY_LABELS[videoRecordingQuality]?.title ?? t("videoQuality.hd") }
          : itemId === "auto-download"
            ? { ...items[itemId], value: AUTO_DOWNLOAD_LABELS[autoDownloadPolicy] }
            : itemId === "appearance"
              ? { ...items[itemId], value: APP_THEMES.find((theme) => theme.id === themeId)?.label ?? t("themes.fallback") }
            : itemId === "language"
              ? { ...items[itemId], value: languagePreference === "system" ? t("language.system") : (LOCALE_META_BY_CODE[languagePreference]?.nativeName ?? t("language.english")) }
          : itemId === "devices"
            ? {
                ...items[itemId],
                value:
                  deviceState.loaded && !deviceState.error
                    ? String(deviceState.devices.length)
                    : undefined,
              }
            : items[itemId],
      )}
      onToggle={handleToggle}
    />
  );

  return (
    <SafeAreaView
      style={[styles.safeArea, { backgroundColor: colors.background }]}
    >
      <ScreenTopAccent />
      <ScrollView
        testID="settings-screen"
        contentContainerStyle={styles.content}
        showsVerticalScrollIndicator={false}
      >
        <View style={styles.headerRow}>
          <View style={styles.headerCopy}>
            <ThemedText type="title" style={styles.screenTitle}>
              {t("nav.settings")}
            </ThemedText>
            <ThemedText
              style={styles.screenSubtitle}
              lightColor={colors.textMuted}
              darkColor={colors.textMuted}
            >
              {t("settings.subtitle")}
            </ThemedText>
          </View>

          <ScalePressable
            testID="settings-header-qr"
            accessibilityRole="button"
            accessibilityLabel={t("contactQr.title")}
            onPress={() => router.push("/contact-qr" as Href)}
            style={[
              styles.iconButton,
              {
                backgroundColor: colors.surfaceElevated,
                borderColor: colors.surfaceBorder,
              },
            ]}
            contentStyle={{ alignItems: "center", justifyContent: "center" }}
          >
            <MaterialIcons
              name="qr-code-scanner"
              size={28}
              color={colors.text}
            />
          </ScalePressable>
        </View>

        <SettingsSection section={category("account", "edit-profile")} onToggle={handleToggle} />

        <SettingsSection section={category("privacy")}>
          <ReadReceiptsCard />
          <GroupAddPolicyCard />
          <BlockedUsersCard />
          {rows("group-unverified-block")}
          <WhatsThis
            testID="settings-group-unverified-help"
            text={t("settings.unverifiedHelp")}
          />
          <SealedSenderCard />
          {rows("privacy")}
        </SettingsSection>

        <SettingsSection section={category("security")}>
          <AppLockCard />
          <KtWitnessCard />
          <SecuritySummaryCard />
        </SettingsSection>

        <SettingsSection section={category("appearance")}>
          <ThemesCard />
          {rows("appearance", "language", "calendar-digits", "fast-mode", "notifications")}
          <BackgroundDeliveryCard />
        </SettingsSection>

        <SettingsSection section={category("network")}>
          <ServersCard />
          {rows("devices")}
          <MeshCard part="main" />
        </SettingsSection>

        <SettingsSection section={category("data")}>
          <BackupCard />
          <StorageSummaryCard />
          {rows("auto-download", "voice-video")}
        </SettingsSection>

        <SettingsSection section={category("about")}>
          <UpdateCard />
          <AboutLegalCard />
          <CrashReportsCard />
        </SettingsSection>

        <SettingsSection section={category("account-management")}>
          <AccountDataCard />
          <ScalePressable
            accessibilityRole="button"
            testID="settings-logout-button"
            accessibilityLabel={t("common.logOut")}
            onPress={handleLogoutPress}
            contentStyle={styles.logoutContent}
            style={[
              styles.logoutRow,
              {
                backgroundColor: colors.errorSurface,
                borderColor: colors.errorBorder,
              },
            ]}
          >
            <MaterialIcons name="logout" size={20} color={colors.error} />
            <ThemedText
              style={[styles.logoutText, { color: colors.error }]}
            >
              {t("common.logOut")}
            </ThemedText>
          </ScalePressable>
        </SettingsSection>
        <AdvancedSection items={items} onToggle={handleToggle} />
      </ScrollView>
      <SignOutConfirmModal
        visible={confirmVisible}
        busy={signingOut}
        onCancel={() => setConfirmVisible(false)}
        onConfirm={handleConfirmLogout}
      />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safeArea: {
    flex: 1,
  },
  content: {
    paddingHorizontal: 18,
    paddingTop: 14,
    paddingBottom: 100,
    gap: 24,
  },
  headerRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 14,
  },
  headerCopy: {
    flex: 1,
    minWidth: 0,
  },
  screenTitle: {
    fontSize: 34,
    lineHeight: 42,
  },
  screenSubtitle: {
    marginTop: 4,
    fontSize: 14,
    lineHeight: 20,
  },
  iconButton: {
    width: 48,
    height: 48,
    alignItems: "center",
    justifyContent: "center",
    borderWidth: 1,
    borderRadius: 18,
  },
  logoutRow: {
    borderWidth: 1,
    borderRadius: 18,
    paddingVertical: 14,
    paddingHorizontal: 16,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
  },
  logoutContent: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
    minWidth: 0,
  },
  logoutText: {
    flexShrink: 1,
    minWidth: 0,
    fontSize: 16,
    fontWeight: "700",
    textAlign: "center",
  },
});
