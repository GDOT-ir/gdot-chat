import type { AppColorScheme } from "@/constants/theme";
import MaterialIcons from "@expo/vector-icons/MaterialIcons";
import React, { useMemo } from "react";
import { ActivityIndicator, Modal, Pressable, StyleSheet, View } from "react-native";

import { ThemedText } from "@/components/themed-text";
import { ScalePressable } from "@/components/ui/scale-pressable";
import { useColors } from "@/stores/theme-store";

import { t } from "@/lib/i18n";
export const SIGN_OUT_WARNING_TITLE = t("signOut.title");
export const SIGN_OUT_WARNING_BODY =
  t("signOut.warning");

type Props = {
  visible: boolean;
  busy?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
};

/** SEC-04: themed, explicit warning before the destructive logout. */
export function SignOutConfirmModal({ visible, busy = false, onCancel, onConfirm }: Props) {
  const colors = useColors();
  const styles = useMemo(() => createStyles(colors), [colors]);

  return (
    <Modal
      visible={visible}
      transparent
      animationType="fade"
      onRequestClose={busy ? undefined : onCancel}
      testID="sign-out-confirm-modal"
    >
      <Pressable
        style={styles.backdrop}
        onPress={busy ? undefined : onCancel}
        accessibilityLabel={t("common.dismiss")}
      >
        <Pressable
          style={[
            styles.card,
            { backgroundColor: colors.surfaceElevated, borderColor: colors.surfaceBorder },
          ]}
          onPress={() => undefined}
        >
          <View
            style={[
              styles.iconWrap,
              { backgroundColor: colors.errorSurface },
            ]}
          >
            <MaterialIcons name="delete-forever" size={28} color={colors.error} />
          </View>
          <ThemedText type="subtitle" style={[styles.title, { color: colors.text }]}>
            {SIGN_OUT_WARNING_TITLE}
          </ThemedText>
          <ThemedText style={[styles.body, { color: colors.textMuted }]}>
            {SIGN_OUT_WARNING_BODY}
          </ThemedText>

          <View style={styles.actions}>
            <ScalePressable
              accessibilityRole="button"
              accessibilityLabel={t("mesh.cancel")}
              disabled={busy}
              onPress={onCancel}
              style={[
                styles.button,
                { backgroundColor: colors.surface, borderColor: colors.surfaceBorder },
              ]}
              contentStyle={{ alignItems: "center", justifyContent: "center" }}
            >
              <ThemedText style={[styles.buttonText, { color: colors.text }]}>{t("mesh.cancel")}</ThemedText>
            </ScalePressable>
            <ScalePressable
              accessibilityRole="button"
              accessibilityLabel={t("signOut.deleteAndLogOut")}
              disabled={busy}
              onPress={onConfirm}
              style={[
                styles.button,
                {
                  backgroundColor: colors.errorSurface,
                  borderColor: colors.errorBorder,
                },
              ]}
              contentStyle={{ alignItems: "center", justifyContent: "center" }}
            >
              {busy ? (
                <ActivityIndicator color={colors.error} />
              ) : (
                <ThemedText style={[styles.dangerText, { color: colors.error }]}>
                  {t("signOut.deleteAndLogOut")}
                </ThemedText>
              )}
            </ScalePressable>
          </View>
        </Pressable>
      </Pressable>
    </Modal>
  );
}

const createStyles = (colors: AppColorScheme) => StyleSheet.create({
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
  body: { fontSize: 15, lineHeight: 22 },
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
