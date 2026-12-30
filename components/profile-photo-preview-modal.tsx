import React, { useMemo } from "react";
import { Image, Modal, StyleSheet, View } from "react-native";

import { ThemedText } from "@/components/themed-text";
import { ScalePressable } from "@/components/ui/scale-pressable";
import type { AppColorScheme } from "@/constants/theme";
import { t } from "@/lib/i18n";
import { useColors } from "@/stores/theme-store";

export type ProfilePhotoPreviewModalProps = {
  visible: boolean;
  photoUri: string | null;
  onClose: () => void;
};

export function ProfilePhotoPreviewModal({
  visible,
  photoUri,
  onClose,
}: ProfilePhotoPreviewModalProps) {
  const colors = useColors();
  const styles = useMemo(() => createStyles(colors), [colors]);

  return (
    <Modal
      visible={visible && Boolean(photoUri)}
      transparent
      animationType="fade"
      onRequestClose={onClose}
    >
      <View testID="profile-photo-preview-modal" style={styles.backdrop}>
        <View style={styles.card}>
          {photoUri ? (
            <Image
              testID="profile-photo-preview-image"
              source={{ uri: photoUri }}
              style={styles.image}
              resizeMode="contain"
            />
          ) : null}
          <ScalePressable
            testID="profile-photo-preview-close"
            accessibilityRole="button"
            onPress={onClose}
            style={styles.closeBtn}
            contentStyle={styles.closeBtnContent}
          >
            <ThemedText
              style={styles.closeText}
              lightColor={colors.onTint}
              darkColor={colors.onTint}
            >
              {t("profilePhoto.previewClose")}
            </ThemedText>
          </ScalePressable>
        </View>
      </View>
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
      maxWidth: 360,
      borderRadius: 20,
      padding: 16,
      gap: 16,
      backgroundColor: colors.surfaceElevated,
      borderWidth: 1,
      borderColor: colors.surfaceBorder,
      alignItems: "center",
    },
    image: {
      width: 280,
      height: 280,
      borderRadius: 16,
    },
    closeBtn: {
      alignSelf: "stretch",
      borderRadius: 12,
      backgroundColor: colors.tint,
    },
    closeBtnContent: {
      paddingVertical: 12,
      alignItems: "center",
      justifyContent: "center",
    },
    closeText: {
      fontWeight: "700",
    },
  });
