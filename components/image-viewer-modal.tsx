import type { AppColorScheme } from "@/constants/theme";
import { useColors } from "@/stores/theme-store";
import { Ionicons } from "@expo/vector-icons";
import React, { useMemo } from "react";
import { Image } from "expo-image";
import { Modal, Pressable, StyleSheet, View } from "react-native";

import { ThemedText } from "@/components/themed-text";

import { t } from "@/lib/i18n";
export type ImageViewerModalProps = {
  /** In-memory data URI of the decrypted photo (never a plaintext file). */
  uri: string | null;
  title?: string;
  onClose: () => void;
  testID?: string;
};

/** Fullscreen photo viewer opened from an image bubble. */
export function ImageViewerModal({ uri, title, onClose, testID = "image-viewer" }: ImageViewerModalProps) {
  const colors = useColors();
  const styles = useMemo(() => createStyles(colors), [colors]);
  return (
    <Modal visible={!!uri} transparent animationType="fade" onRequestClose={onClose} statusBarTranslucent>
      <View style={styles.backdrop} testID={testID}>
        {uri ? (
          <Image
            source={{ uri }}
            style={styles.image}
            contentFit="contain"
            cachePolicy="memory"
            accessibilityIgnoresInvertColors
            testID={`${testID}-image`}
          />
        ) : null}
        <View style={styles.topBar}>
          {title ? (
            <ThemedText style={styles.title} numberOfLines={1}>
              {title}
            </ThemedText>
          ) : (
            <View style={{ flex: 1 }} />
          )}
          <Pressable
            onPress={onClose}
            accessibilityRole="button"
            accessibilityLabel={t("bubbles.closePhotoA11y")}
            hitSlop={12}
            testID={`${testID}-close`}
            style={styles.close}
          >
            <Ionicons name="close" size={28} color={colors.mediaText} />
          </Pressable>
        </View>
      </View>
    </Modal>
  );
}

const createStyles = (colors: AppColorScheme) => StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: colors.mediaBackdrop, justifyContent: "center" },
  image: { width: "100%", height: "100%" },
  topBar: {
    position: "absolute",
    top: 40,
    left: 16,
    right: 16,
    flexDirection: "row",
    alignItems: "center",
  },
  title: { flex: 1, color: colors.mediaText, fontSize: 15, marginEnd: 12 },
  close: { padding: 4 },
});
