import type { AppColorScheme } from "@/constants/theme";
import MaterialIcons from "@expo/vector-icons/MaterialIcons";
import React, { useMemo } from "react";
import { Modal, Pressable, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { ThemedText } from "@/components/themed-text";
import { useColors } from "@/stores/theme-store";

export type AttachmentSource = "gallery" | "camera" | "file";

const OPTIONS: { source: AttachmentSource; label: string; hint: string; icon: keyof typeof MaterialIcons.glyphMap }[] = [
  { source: "gallery", label: "Gallery", hint: "Photos and videos", icon: "photo-library" },
  { source: "camera", label: "Camera", hint: "Take a photo or video", icon: "photo-camera" },
  { source: "file", label: "File", hint: "Any document or file", icon: "insert-drive-file" },
];

export type AttachmentMenuProps = {
  visible: boolean;
  onSelect: (source: AttachmentSource) => void;
  onClose: () => void;
  testIDPrefix?: string;
};

/** GC-15: the attachment button's menu — Gallery, Camera, File. */
export function AttachmentMenu({ visible, onSelect, onClose, testIDPrefix = "attach" }: AttachmentMenuProps) {
  const colors = useColors();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const insets = useSafeAreaInsets();
  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose} testID={`${testIDPrefix}-menu`}>
      <Pressable style={styles.backdrop} onPress={onClose} accessibilityLabel="Close attachment menu">
        <Pressable
          onPress={() => undefined}
          style={[
            styles.sheet,
            { backgroundColor: colors.surfaceElevated, borderColor: colors.surfaceBorder, paddingBottom: 12 + insets.bottom },
          ]}
        >
          <View style={styles.row}>
            {OPTIONS.map((o) => (
              <Pressable
                key={o.source}
                testID={`${testIDPrefix}-${o.source}`}
                accessibilityRole="button"
                accessibilityLabel={o.label}
                accessibilityHint={o.hint}
                onPress={() => onSelect(o.source)}
                style={({ pressed }) => [styles.option, pressed && { opacity: 0.7 }]}
              >
                <View style={[styles.iconCircle, { backgroundColor: colors.primary }]}>
                  <MaterialIcons name={o.icon} size={26} color={colors.onPrimary} />
                </View>
                <ThemedText style={[styles.label, { color: colors.text }]}>{o.label}</ThemedText>
              </Pressable>
            ))}
          </View>
          <Pressable
            testID={`${testIDPrefix}-cancel`}
            accessibilityRole="button"
            accessibilityLabel="Cancel"
            onPress={onClose}
            style={[styles.cancel, { borderColor: colors.surfaceBorder }]}
          >
            <ThemedText style={{ color: colors.textMuted }}>Cancel</ThemedText>
          </Pressable>
        </Pressable>
      </Pressable>
    </Modal>
  );
}

const createStyles = (colors: AppColorScheme) => StyleSheet.create({
  backdrop: { flex: 1, justifyContent: "flex-end", backgroundColor: colors.overlay },
  sheet: {
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    borderWidth: StyleSheet.hairlineWidth,
    paddingTop: 18,
    paddingHorizontal: 16,
    gap: 14,
  },
  row: { flexDirection: "row", justifyContent: "space-around" },
  option: { alignItems: "center", gap: 8, minWidth: 80, paddingVertical: 4 },
  iconCircle: { width: 56, height: 56, borderRadius: 28, alignItems: "center", justifyContent: "center" },
  label: { fontSize: 14, fontWeight: "600" },
  cancel: { alignItems: "center", paddingVertical: 12, borderTopWidth: StyleSheet.hairlineWidth },
});
