import { useLighterMode } from "@/lib/ui/lighter-mode";
import React, { useEffect } from "react";
import {
  Modal,
  Platform,
  Pressable,
  StyleSheet,
  View,
  useWindowDimensions,
} from "react-native";

import { ThemedText } from "@/components/themed-text";
import { withAlpha } from "@/lib/ui/contrast";
import { useColors } from "@/stores/theme-store";

import { t } from "@/lib/i18n";
type ErrorHandlerButtonProps = {
  /** Shown when a gesture was too short (e.g. under one second). */
  message: string | null;
  /** Called after auto-dismiss or when the user taps the banner. */
  onDismiss: () => void;
};

/**
 * Modal-style error surface for the chat composer (backdrop + card).
 */
export function ErrorHandlerButton({ message, onDismiss }: ErrorHandlerButtonProps) {
  const { lighterInterface } = useLighterMode();
  const colors = useColors();
  const { width } = useWindowDimensions();
  const cardMax = Math.min(360, width - 48);
  // Android draws outset box shadows only on API 28 and newer.
  const supportsBoxShadow = Platform.OS !== "android" || Number(Platform.Version) >= 28;

  useEffect(() => {
    if (!message) return;
    const t = setTimeout(onDismiss, 4500);
    return () => clearTimeout(t);
  }, [message, onDismiss]);

  return (
    <Modal
      visible={!!message}
      transparent
      animationType="none"
      onRequestClose={onDismiss}
      statusBarTranslucent
    >
      <View style={StyleSheet.absoluteFill}>
        <Pressable
          testID="composer-error-modal-backdrop"
          style={[styles.backdrop, { backgroundColor: colors.overlay }]}
          onPress={onDismiss}
          accessibilityRole="button"
          accessibilityLabel={t("headsUp.dismissA11y")}
        />
        <View style={styles.centerWrap} pointerEvents="box-none">
          <View
            testID="composer-error-modal-shadow"
            collapsable={false}
            style={[
              styles.shadowWrapper,
              {
                maxWidth: cardMax,
                ...(supportsBoxShadow && !lighterInterface
                  ? {
                      boxShadow: [
                        {
                          offsetX: 0,
                          offsetY: 0,
                          blurRadius: 16,
                          spreadDistance: 0,
                          color: withAlpha(colors.shadow, 0.18),
                        },
                      ],
                    }
                  : {}),
              },
            ]}
          >
            <View
              testID="composer-error-modal-card"
              style={[
                styles.card,
                {
                  backgroundColor: colors.surfaceElevated,
                  borderColor: colors.surfaceBorder,
                },
              ]}
            >
              <Pressable
                onPress={onDismiss}
                accessibilityRole="alert"
                style={styles.cardInner}
              >
                <ThemedText
                  style={[styles.title, { color: colors.text }]}
                  lightColor={colors.text}
                  darkColor={colors.text}
                >
                  {t("headsUp.title")}
                </ThemedText>
                <ThemedText
                  style={[styles.body, { color: colors.textSecondary }]}
                  lightColor={colors.textSecondary}
                  darkColor={colors.textSecondary}
                >
                  {message ?? ""}
                </ThemedText>
                <ThemedText
                  style={[styles.tapHint, { color: colors.tint }]}
                  lightColor={colors.tint}
                  darkColor={colors.tint}
                >
                  {t("headsUp.dismiss")}
                </ThemedText>
              </Pressable>
            </View>
          </View>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    ...StyleSheet.absoluteFill,
  },
  centerWrap: {
    ...StyleSheet.absoluteFill,
    justifyContent: "center",
    alignItems: "center",
    paddingHorizontal: 24,
  },
  shadowWrapper: {
    width: "100%",
    borderRadius: 20,
    overflow: "visible",
    elevation: 0,
  },
  card: {
    width: "100%",
    borderRadius: 20,
    borderWidth: 1,
    overflow: "hidden",
  },
  cardInner: {
    paddingHorizontal: 20,
    paddingVertical: 18,
  },
  title: {
    fontSize: 17,
    fontWeight: "700",
    marginBottom: 8,
  },
  body: {
    fontSize: 15,
    lineHeight: 22,
  },
  tapHint: {
    marginTop: 14,
    fontSize: 13,
    fontWeight: "600",
  },
});
