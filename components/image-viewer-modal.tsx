import { Ionicons } from "@expo/vector-icons";
import React from "react";
import { Image, Modal, Pressable, StyleSheet, View } from "react-native";

import { ThemedText } from "@/components/themed-text";

export type ImageViewerModalProps = {
  /** In-memory data URI of the decrypted photo (never a plaintext file). */
  uri: string | null;
  title?: string;
  onClose: () => void;
  testID?: string;
};

/** Fullscreen photo viewer opened from an image bubble. */
export function ImageViewerModal({ uri, title, onClose, testID = "image-viewer" }: ImageViewerModalProps) {
  return (
    <Modal visible={!!uri} transparent animationType="fade" onRequestClose={onClose} statusBarTranslucent>
      <View style={styles.backdrop} testID={testID}>
        {uri ? (
          <Image
            source={{ uri }}
            style={styles.image}
            resizeMode="contain"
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
            accessibilityLabel="Close photo"
            hitSlop={12}
            testID={`${testID}-close`}
            style={styles.close}
          >
            <Ionicons name="close" size={28} color="#fff" />
          </Pressable>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: "#000", justifyContent: "center" },
  image: { width: "100%", height: "100%" },
  topBar: {
    position: "absolute",
    top: 40,
    left: 16,
    right: 16,
    flexDirection: "row",
    alignItems: "center",
  },
  title: { flex: 1, color: "#fff", fontSize: 15, marginRight: 12 },
  close: { padding: 4 },
});
