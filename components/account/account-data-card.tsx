import MaterialIcons from "@expo/vector-icons/MaterialIcons";
import React, { useState } from "react";
import { ActivityIndicator, Alert, StyleSheet, View } from "react-native";

import { DeleteAccountModal } from "@/components/account/delete-account-modal";
import { ThemedText } from "@/components/themed-text";
import { ScalePressable } from "@/components/ui/scale-pressable";
import { accountExportFileIo } from "@/lib/account/account-export-io";
import {
  createDeviceStepUpProofProvider,
  deleteAccountFlow,
  exportAndShareAccountData,
  type AccountExportFileIo,
} from "@/lib/account/account-lifecycle";
import type { AccountsApi } from "@/lib/api/accounts-api";
import type { AccountDeleteChallengeProof } from "@/lib/auth/challenge-login";
import { localChallengeSigner } from "@/lib/auth/registration";
import { LOGIN_ORIGIN } from "@/lib/config";
import { useAuth } from "@/lib/providers/auth-provider";
import { useAppServices } from "@/lib/services/app-services-context";
import type { DestructiveSignOutResult } from "@/lib/session/destructive-sign-out";
import { useColors } from "@/stores/theme-store";
import { friendlyErrorMessage } from "@/lib/ui/friendly-error";

export type AccountDataCardProps = {
  accountsApi?: Pick<AccountsApi, "exportMyAccountData" | "deleteMyAccount">;
  fileIo?: AccountExportFileIo;
  fetchCurrentUsername?: () => Promise<string | null>;
  getStepUpProof?: () => Promise<AccountDeleteChallengeProof>;
  onAccountDeleted?: () => Promise<DestructiveSignOutResult>;
};

/**
 * SEC-22: Settings card wiring GDPR data export and permanent server-side account deletion
 * directly into the real app APIs, native share sheet, and local destructive wipe.
 */
export function AccountDataCard({
  accountsApi: accountsApiProp,
  fileIo = accountExportFileIo,
  fetchCurrentUsername,
  getStepUpProof: getStepUpProofProp,
  onAccountDeleted,
}: AccountDataCardProps) {
  const colors = useColors();
  const services = useAppServices();
  const { completeAccountDeletion, signOut } = useAuth();
  const accountsApi = accountsApiProp ?? services.accountsApi;

  const [exporting, setExporting] = useState(false);
  const [modalVisible, setModalVisible] = useState(false);
  const [expectedUsername, setExpectedUsername] = useState<string | null>(null);
  const [loadingUsername, setLoadingUsername] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const handleExportPress = () => {
    if (exporting) return;
    setExporting(true);
    void exportAndShareAccountData({ accountsApi, fileIo })
      .catch((err) => {
        Alert.alert(
          "Export failed",
          friendlyErrorMessage(err, "Could not export your account data. Try again.", "account-data-card"),
        );
      })
      .finally(() => setExporting(false));
  };

  const handleOpenDelete = () => {
    setDeleteError(null);
    setModalVisible(true);
    setLoadingUsername(true);
    const loadUsername =
      fetchCurrentUsername ??
      (async () => {
        const userId = await services.authStore.getUserId();
        if (!userId) return null;
        const profile = await services.usersApi.getProfile(userId);
        return profile.username;
      });
    void loadUsername()
      .then((name) => setExpectedUsername(name))
      .catch(() => setExpectedUsername(null))
      .finally(() => setLoadingUsername(false));
  };

  const handleConfirmDelete = (typedUsername: string) => {
    setDeleteError(null);
    setDeleting(true);
    const wipeLocal = onAccountDeleted ?? completeAccountDeletion ?? signOut;
    const getStepUpProof =
      getStepUpProofProp ??
      createDeviceStepUpProofProvider({
        authApi: services.authApi,
        getUserId: () => services.authStore.getUserId(),
        getSigner: () =>
          localChallengeSigner({
            identityStore: services.identityStore,
            cryptoKeyStore: services.cryptoKeyStore,
            ownIdentityStore: services.ownIdentityStore,
            hardwareKeys: services.hardwareKeys,
            loginOrigin: LOGIN_ORIGIN,
          }),
      });
    void deleteAccountFlow({
      confirmUsername: typedUsername,
      accountsApi,
      getStepUpProof,
      wipeLocal,
    })
      .then(({ local }) => {
        setModalVisible(false);
        if (local.failures.length > 0) {
          Alert.alert(
            "Account deleted",
            "Your account was deleted from the server, but some local data could not be removed: " +
              local.failures.map((f) => f.step).join(", ") +
              ". It is encrypted and its key was deleted.",
          );
        }
      })
      .catch((err) => {
        setDeleteError(
          friendlyErrorMessage(err, "Could not delete your account. Your local data has not been wiped.", "account-data-card"),
        );
      })
      .finally(() => setDeleting(false));
  };

  return (
    <View
      testID="account-data-card"
      style={[
        styles.card,
        {
          backgroundColor: colors.surface,
          borderColor: colors.surfaceBorder,
        },
      ]}
    >
      <View style={styles.header}>
        <MaterialIcons name="privacy-tip" size={20} color={colors.primary} />
        <ThemedText type="subtitle" style={[styles.title, { color: colors.text }]}>
          Account &amp; Privacy Data
        </ThemedText>
      </View>

      <ThemedText style={[styles.subtitle, { color: colors.textMuted }]}>
        Download a copy of the account details stored on the server, or permanently delete your
        account from both the server and this phone.
      </ThemedText>

      <ScalePressable
        testID="settings-export-data-button"
        accessibilityRole="button"
        accessibilityLabel="Export my data"
        disabled={exporting}
        onPress={handleExportPress}
        contentStyle={styles.actionContent}
        style={[
          styles.actionRow,
          {
            backgroundColor: colors.surfaceElevated,
            borderColor: colors.surfaceBorder,
          },
        ]}
      >
        {exporting ? (
          <ActivityIndicator size="small" color={colors.primary} />
        ) : (
          <MaterialIcons name="download" size={20} color={colors.primary} />
        )}
        <ThemedText style={[styles.actionText, { color: colors.text }]}>
          {exporting ? "Preparing export…" : "Export My Data"}
        </ThemedText>
      </ScalePressable>

      <ScalePressable
        testID="settings-delete-account-button"
        accessibilityRole="button"
        accessibilityLabel="Delete account"
        disabled={deleting}
        onPress={handleOpenDelete}
        contentStyle={styles.actionContent}
        style={[
          styles.actionRow,
          {
            backgroundColor: colors.errorSurface,
            borderColor: colors.errorBorder,
          },
        ]}
      >
        <MaterialIcons name="delete-forever" size={20} color={colors.error} />
        <ThemedText style={[styles.dangerText, { color: colors.error }]}>
          Delete Account
        </ThemedText>
      </ScalePressable>

      <DeleteAccountModal
        visible={modalVisible}
        expectedUsername={expectedUsername}
        loadingUsername={loadingUsername}
        busy={deleting}
        error={deleteError}
        onCancel={() => setModalVisible(false)}
        onConfirm={handleConfirmDelete}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    borderWidth: 1,
    borderRadius: 18,
    padding: 16,
    gap: 12,
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  title: {
    flex: 1,
    minWidth: 0,
    fontSize: 17,
    lineHeight: 22,
  },
  subtitle: {
    fontSize: 13,
    lineHeight: 19,
  },
  actionRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 10,
    borderWidth: 1,
    borderRadius: 16,
    paddingVertical: 13,
  },
  actionContent: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 10,
    minWidth: 0,
  },
  actionText: {
    flexShrink: 1,
    minWidth: 0,
    textAlign: "center",
    fontSize: 15,
    fontWeight: "600",
  },
  dangerText: {
    flexShrink: 1,
    minWidth: 0,
    textAlign: "center",
    fontSize: 15,
    fontWeight: "700",
  },
});
