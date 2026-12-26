import { StyleSheet, View } from "react-native";

import {
  deliveryIndicatorForStatus,
  deliveryTransportBadgeLabel,
} from "@/components/reactions/delivery-status";
import { ThemedText } from "@/components/themed-text";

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
  const indicator = deliveryIndicatorForStatus(isMine, deliveryStatus);
  const transportBadge = deliveryTransportBadgeLabel(deliveryTransport);
  const accentColor =
    indicator.tone === "read"
      ? (readTickColor ?? timeColor)
      : indicator.tone === "failed"
        ? (failedTickColor ?? timeColor)
        : indicator.tone === "waiting"
          ? timeColor
          : undefined;

  return (
    <View style={styles.metaRow}>
      {transportBadge ? (
        <ThemedText
          testID={messageId ? "mesh-delivery-badge-" + messageId : "delivery-transport-mesh"}
          style={[styles.meshBadge, { color: timeColor }]}
        >
          {transportBadge}
        </ThemedText>
      ) : null}
      <ThemedText style={[styles.timeText, { color: timeColor }]}>
        {time}
        {indicator.text && !accentColor ? indicator.text : null}
        {indicator.text && accentColor ? (
          <ThemedText
            testID={"delivery-tick-" + indicator.tone}
            accessibilityLabel={indicator.label}
            style={[styles.timeText, styles.accentTick, { color: accentColor }]}
          >
            {indicator.text}
          </ThemedText>
        ) : null}
      </ThemedText>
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
});
