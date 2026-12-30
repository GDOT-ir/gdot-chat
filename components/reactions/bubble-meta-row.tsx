import React, { useState } from "react";
import { Modal, Pressable, StyleSheet, View, useWindowDimensions } from "react-native";

import {
  deliveryGlyphForStatus,
  deliveryIndicatorForStatus,
  deliveryTransportBadgeLabel,
} from "@/components/reactions/delivery-status";
import { ThemedText } from "@/components/themed-text";
import { useColors } from "@/stores/theme-store";

import { t } from "@/lib/i18n";
export type BubbleMetaRowProps = {
  messageId?: string;
  time: string;
  isMine: boolean;
  timeColor: string;
  deliveryStatus?: string;
  deliveryTransport?: "server" | "mesh";
  readTickColor?: string;
  failedTickColor?: string;
};

/**
 * Shared timestamp + outgoing delivery/seen ticks + Mesh transport badge
 * rendered at the footer of both text and media bubbles in 1:1 and group chats.
 */
export function BubbleMetaRow({
  messageId,
  time,
  isMine,
  timeColor,
  deliveryStatus,
  deliveryTransport,
  readTickColor,
  failedTickColor,
}: BubbleMetaRowProps) {
  const colors = useColors();
  const { fontScale } = useWindowDimensions();
  const [showWaiting, setShowWaiting] = useState(false);
  const indicator = deliveryIndicatorForStatus(isMine, deliveryStatus);
  const glyph = deliveryGlyphForStatus(isMine, deliveryStatus);
  const transportBadge = deliveryTransportBadgeLabel(deliveryTransport);
  const accentColor =
    indicator.tone === "read"
      ? (readTickColor ?? timeColor)
      : indicator.tone === "failed"
        ? (failedTickColor ?? timeColor)
        : indicator.tone === "waiting"
          ? timeColor
          : undefined;
  const waiting = indicator.tone === "waiting";
  const slotWidth = Math.ceil(26 * Math.max(1, fontScale || 1));

  return (
    <View
      testID={messageId ? "bubble-meta-" + messageId : undefined}
      style={styles.metaRow}
    >
      {transportBadge ? (
        <ThemedText
          testID={messageId ? "mesh-delivery-badge-" + messageId : "delivery-transport-mesh"}
          style={[styles.meshBadge, { color: timeColor }]}
        >
          {transportBadge}
        </ThemedText>
      ) : null}
      <View style={styles.timeAndStatus}>
        <ThemedText style={[styles.timeText, { color: timeColor }]}>
          {time}
        </ThemedText>
        {isMine ? (
          <View
            testID={messageId ? "delivery-status-slot-" + messageId : "delivery-status-slot"}
            style={[styles.statusSlot, { width: slotWidth }]}
          >
            {glyph ? (
              waiting ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={indicator.label}
                  accessibilityHint={t("bubbles.deliveryNoticeHint")}
                  hitSlop={8}
                  onPress={() => setShowWaiting(true)}
                  style={styles.waitingButton}
                >
                  <ThemedText
                    testID="delivery-tick-waiting"
                    numberOfLines={1}
                    style={[styles.timeText, styles.accentTick, { color: accentColor ?? timeColor }]}
                  >
                    {glyph}
                  </ThemedText>
                </Pressable>
              ) : (
                <ThemedText
                  testID={"delivery-tick-" + indicator.tone}
                  accessibilityLabel={indicator.label}
                  numberOfLines={1}
                  style={[
                    styles.timeText,
                    accentColor ? styles.accentTick : null,
                    { color: accentColor ?? timeColor },
                  ]}
                >
                  {glyph}
                </ThemedText>
              )
            ) : null}
          </View>
        ) : null}
      </View>
      {waiting && showWaiting ? (
        <Modal
          transparent
          animationType="fade"
          visible
          onRequestClose={() => setShowWaiting(false)}
        >
          <Pressable
            style={styles.modalBackdrop}
            accessibilityRole="button"
            accessibilityLabel={t("bubbles.closeDeliveryNotice")}
            onPress={() => setShowWaiting(false)}
          >
            <View
              style={[
                styles.modalCard,
                {
                  backgroundColor: colors.surfaceElevated,
                  borderColor: colors.surfaceBorder,
                },
              ]}
            >
              <ThemedText
                testID="delivery-waiting-notice"
                style={[styles.modalText, { color: colors.text }]}
              >
                ◷ {indicator.label}
              </ThemedText>
            </View>
          </Pressable>
        </Modal>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  metaRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-end",
    alignSelf: "flex-end",
    gap: 6,
    marginTop: 4,
  },
  timeAndStatus: {
    flexDirection: "row",
    alignItems: "center",
  },
  statusSlot: {
    alignItems: "flex-end",
    justifyContent: "center",
    flexShrink: 0,
  },
  waitingButton: {
    alignItems: "flex-end",
  },
  meshBadge: {
    fontSize: 10,
    fontWeight: "600",
    opacity: 0.85,
  },
  timeText: {
    fontSize: 11,
    alignSelf: "flex-end",
  },
  accentTick: {
    fontWeight: "700",
  },
  modalBackdrop: {
    flex: 1,
    justifyContent: "center",
    alignItems: "center",
    padding: 24,
  },
  modalCard: {
    paddingHorizontal: 20,
    paddingVertical: 16,
    borderRadius: 14,
    borderWidth: 1,
  },
  modalText: {
    fontSize: 15,
  },
});
