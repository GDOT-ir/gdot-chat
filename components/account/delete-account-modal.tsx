import MaterialIcons from "@expo/vector-icons/MaterialIcons";
import React, { useMemo, useState } from "react";
import {
  ActivityIndicator,
  Modal,
  Pressable,
  StyleSheet,
  TextInput,
  View,
} from "react-native";

import { ThemedText } from "@/components/themed-text";
import { ScalePressable } from "@/components/ui/scale-pressable";
import type { AppColorScheme } from "@/constants/theme";
import { matchesConfirmUsername } from "@/lib/account/account-lifecycle";
import { useColors } from "@/stores/theme-store";

export const DELETE_ACCOUNT_WARNING_TITLE = "Permanently delete your account?";
export const DELETE_ACCOUNT_WARNING_BODY =
  "This permanently deletes your account, devices, keys, pending messages, group memberships, " +
  "and uploaded media from the server, AND erases all local chats and keys from this phone. " +
  "Your username stays reserved and this action cannot be undone.";

type Props = {
  visible: boolean;
  expectedUsername: string | null;
  loadingUsername?: boolean;
  busy?: boolean;
  error?: string | null;
  onCancel: () => void;
  onConfirm: (typedUsername: string) => void;
};

/** SEC-22: two-step confirmation modal requiring the user to type their username. */
export function DeleteAccountModal({
  visible,
  expectedUsername,
  loadingUsername = false,
  busy = false,
  error = null,
  onCancel,
  onConfirm,
}: Props) {
  const colors = useColors();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const [typedUsername, setTypedUsername] = useState("");
  const [focused, setFocused] = useState(false);

  const [prevVisible, setPrevVisible] = useState(visible);
  if (visible !== prevVisible) {
    setPrevVisible(visible);
    if (!visible) {
      setTypedUsername("");
      setFocused(false);
    }
  }

  const canConfirm = !busy && matchesConfirmUsername(typedUsername, expectedUsername);

  return (
    <Modal
      visible={visible}
      transparent
      animationType="fade"
      onRequestClose={busy ? undefined : onCancel}
      testID="delete-account-modal"
    >
      <Pressable
        style={styles.backdrop}
        onPress={busy ? undefined : onCancel}
        accessibilityLabel="Dismiss"
      >
        <Pressable
          style={[
            styles.card,
            { backgroundColor: colors.surfaceElevated, borderColor: colors.surfaceBorder },
          ]}
          onPress={() => undefined}
        >
          <View style={[styles.iconWrap, { backgroundColor: colors.errorSurface }]}>
            <MaterialIcons name="warning-amber" size={28} color={colors.error} />
          </View>

          <ThemedText type="subtitle" style={[styles.title, { color: colors.text }]}>
            {DELETE_ACCOUNT_WARNING_TITLE}
          </ThemedText>

          <ThemedText style={[styles.body, { color: colors.textMuted }]}>
            {DELETE_ACCOUNT_WARNING_BODY}
          </ThemedText>

          <View style={styles.confirmBlock}>
            <ThemedText style={[styles.prompt, { color: colors.text }]}>
              {loadingUsername
                ? "Loading your username…"
                : expectedUsername
                  ? `Type @${expectedUsername} to confirm:`
                  : "Type your username to confirm:"}
            </ThemedText>

            <TextInput
              testID="delete-account-username-input"
              accessibilityLabel="Confirm username"
              value={typedUsername}
              onChangeText={setTypedUsername}
              onFocus={() => setFocused(true)}
              onBlur={() => setFocused(false)}
              autoCapitalize="none"
              autoCorrect={false}
              editable={!busy}
              placeholder={expectedUsername ? `@${expectedUsername}` : "@username"}
              placeholderTextColor={colors.textMuted}
              style={[
                styles.input,
                {
                  color: colors.text,
                  backgroundColor: colors.inputFill,
                  borderColor: focused ? colors.inputBorderFocus : colors.inputBorder,
                },
              ]}
            />
          </View>

          {error ? (
            <ThemedText
              testID="delete-account-error"
              style={[styles.errorText, { color: colors.error }]}
            >
              {error}
            </ThemedText>
          ) : null}

          <View style={styles.actions}>
            <ScalePressable
              accessibilityRole="button"
              accessibilityLabel="Cancel account deletion"
              disabled={busy}
              onPress={onCancel}
              style={[
                styles.button,
                { backgroundColor: colors.surface, borderColor: colors.surfaceBorder },
              ]}
              contentStyle={{ alignItems: "center", justifyContent: "center" }}
            >
              <ThemedText style={[styles.buttonText, { color: colors.text }]}>Cancel</ThemedText>
            </ScalePressable>

            <ScalePressable
              testID="delete-account-confirm-button"
              accessibilityRole="button"
              accessibilityLabel="Permanently delete account"
              disabled={!canConfirm}
              onPress={() => onConfirm(typedUsername)}
              style={[
                styles.button,
                {
                  backgroundColor: colors.errorSurface,
                  borderColor: colors.errorBorder,
                  opacity: canConfirm || busy ? 1 : 0.45,
                },
              ]}
              contentStyle={{ alignItems: "center", justifyContent: "center" }}
            >
              {busy ? (
                <ActivityIndicator color={colors.error} />
              ) : (
                <ThemedText style={[styles.dangerText, { color: colors.error }]}>
                  Delete forever
                </ThemedText>
              )}
            </ScalePressable>
          </View>
        </Pressable>
      </Pressable>
    </Modal>
  );
}

const createStyles = (colors: AppColorScheme) =>
  StyleSheet.create({
    backdrop: {
      flex: 1,
      backgroundColor: colors.overlay,
      alignItems: "center",
      justifyContent: "center",
      padding: 24,
    },
    card: {
      width: "100%",
      maxWidth: 420,
      borderWidth: 1,
      borderRadius: 22,
      padding: 20,
      gap: 12,
    },
    iconWrap: {
      width: 52,
      height: 52,
      borderRadius: 18,
      alignItems: "center",
      justifyContent: "center",
    },
    title: { fontSize: 20, lineHeight: 26 },
    body: { fontSize: 14, lineHeight: 20 },
    confirmBlock: { gap: 8, marginTop: 4 },
    prompt: { fontSize: 14, fontWeight: "600" },
    input: {
      borderWidth: 1,
      borderRadius: 12,
      paddingHorizontal: 12,
      paddingVertical: 10,
      fontSize: 15,
    },
    errorText: { fontSize: 13, lineHeight: 18 },
    actions: { flexDirection: "row", gap: 10, marginTop: 6 },
    button: {
      flex: 1,
      borderWidth: 1,
      borderRadius: 16,
      paddingVertical: 13,
      alignItems: "center",
      justifyContent: "center",
    },
    buttonText: { fontSize: 15, fontWeight: "600" },
    dangerText: { fontSize: 15, fontWeight: "700" },
  });
