import MaterialIcons from "@expo/vector-icons/MaterialIcons";
import { useMemo, useState } from "react";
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
import { FederationStatusCard } from "@/components/federation/federation-status-card";
import { ServersCard } from "@/components/servers/servers-card";
import { CrashReportsCard } from "@/components/telemetry/crash-reports-card";
import { UpdateCard } from "@/components/updates/update-card";
import { AppLockCard } from "@/components/identity/app-lock-card";
import { ScreenTopAccent } from "@/components/screen-top-accent";
import { SecuritySummaryCard } from "@/components/security-summary-card";
import { SettingsSection } from "@/components/settings-section";
import { SignOutConfirmModal } from "@/components/sign-out-confirm-modal";
import { StorageSummaryCard } from "@/components/storage-summary-card";
import { ThemedText } from "@/components/themed-text";
import { ThemesCard } from "@/components/profile-themes-card";
import { ScalePressable } from "@/components/ui/scale-pressable";
import {
  settingsSections,
  type SettingsSection as SettingsSectionType,
} from "@/constants/profile-data";
import { useColorScheme } from "@/hooks/use-color-scheme";
import { useAuth } from "@/lib/providers/auth-provider";
import { useSettingsStore } from "@/stores/settings-store";
import { useColors } from "@/stores/theme-store";

/**
 * Account preferences, theme, storage, and toggles (moved from Profile).
 * Visual polish can follow in a later pass.
 */
export default function SettingsScreen() {
  const colorScheme = useColorScheme() ?? "light";
  const isDark = colorScheme === "dark";
  const { signOut } = useAuth();
  const colors = useColors();
  const toggles = useSettingsStore((state) => state.toggles);
  const setToggle = useSettingsStore((state) => state.setToggle);

  const sections = useMemo<SettingsSectionType[]>(
    () =>
      settingsSections.map((section) => ({
        ...section,
        items: section.items.map((item) =>
          item.hasToggle
            ? {
                ...item,
                enabled:
                  typeof toggles[item.id] === "boolean"
                    ? toggles[item.id]
                    : Boolean(item.enabled),
              }
            : item,
        ),
      })),
    [toggles],
  );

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
            "Logged out",
            "You are logged out, but some local data could not be removed: " +
              result.failures.map((f) => f.step).join(", ") +
              ". It is encrypted and its key was deleted.",
          );
        }
      })
      .catch(() => {
        Alert.alert("Log out", "Could not sign out. Try again.");
      })
      .finally(() => {
        setSigningOut(false);
        setConfirmVisible(false);
      });
  };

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
              Settings
            </ThemedText>
            <ThemedText
              style={styles.screenSubtitle}
              lightColor={colors.textMuted}
              darkColor={colors.textMuted}
            >
              Account, safety, storage, and preferences
            </ThemedText>
          </View>

          <ScalePressable
            onPress={() =>
              Alert.alert(
                "QR scanner",
                "QR contact adding will be connected soon.",
              )
            }
            style={[
              styles.iconButton,
              {
                backgroundColor: colors.surfaceElevated,
                borderColor: colors.surfaceBorder,
              },
            ]}
          >
            <MaterialIcons
              name="qr-code-scanner"
              size={28}
              color={colors.text}
            />
          </ScalePressable>
        </View>

        <View>
          <ThemedText
            type="subtitle"
            style={[styles.sectionLabel, { color: colors.text }]}
            lightColor={colors.text}
            darkColor={colors.text}
          >
            Theme
          </ThemedText>
        </View>

        <ThemesCard />
        <AppLockCard />
        <SecuritySummaryCard />
        <StorageSummaryCard />
        <BackupCard />
        <ServersCard />
        <FederationStatusCard />
        <SealedSenderCard />
        <ReadReceiptsCard />
        <GroupAddPolicyCard />
        <BlockedUsersCard />
        <KtWitnessCard />
        <BackgroundDeliveryCard />
        <MeshCard />
        <UpdateCard />
        <CrashReportsCard />

        {sections.map((section) => (
          <View key={section.id}>
            <SettingsSection section={section} onToggle={handleToggle} />
          </View>
        ))}

        <AccountDataCard />
        <AboutLegalCard />

        <ScalePressable
          accessibilityRole="button"
          testID="settings-logout-button"
          accessibilityLabel="Log out"
          onPress={handleLogoutPress}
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
            Log out
          </ThemedText>
        </ScalePressable>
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
    gap: 18,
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
  sectionLabel: {
    fontSize: 18,
    marginBottom: 4,
    lineHeight: 24,
  },
  logoutRow: {
    marginTop: 4,
    borderWidth: 1,
    borderRadius: 16,
    paddingVertical: 14,
    paddingHorizontal: 16,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
  },
  logoutText: {
    fontSize: 16,
    fontWeight: "700",
  },
});
