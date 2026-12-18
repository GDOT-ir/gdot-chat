import * as Haptics from "expo-haptics";
import { useRef } from "react";
import { Pressable, StyleSheet, View, type ViewStyle } from "react-native";

import { ReactionList } from "@/components/reactions/reaction-list";
import {
  deliveryTicksForStatus,
  deliveryTransportBadgeLabel,
} from "@/components/reactions/delivery-status";
import type { Reaction } from "@/components/reactions/types";
import { ThemedText } from "@/components/themed-text";

export type TextMessageBubbleProps = {
  messageId: string;
  text: string;
  time: string;
  isMine: boolean;
  primaryColor: string;
  timeColor: string;
  /** Cheap outgoing delivery hint: sent / delivered. */
  deliveryStatus?: string;
  /** Round 8: transport used for delivery ("server" | "mesh"). */
  deliveryTransport?: "server" | "mesh";
  bubbleStyle: ViewStyle[];
  reactions: Reaction[];
  myId: string;
  highlightEmoji?: string | null;
  onLongPress: (messageId: string, layout: { x: number; y: number }) => void;
  onReactionPress: (messageId: string, emoji: string) => void;
};

export function TextMessageBubble({
  messageId,
  text,
  time,
  isMine,
  primaryColor,
  timeColor,
  deliveryStatus,
  deliveryTransport,
  bubbleStyle,
  reactions,
  myId,
  highlightEmoji,
  onLongPress,
  onReactionPress,
}: TextMessageBubbleProps) {
  const wrapRef = useRef<View>(null);

  return (
    <View
      style={[styles.wrap, isMine ? styles.wrapMine : styles.wrapTheirs]}
    >
      <Pressable
        ref={wrapRef}
        delayLongPress={300}
        onLongPress={() => {
          void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
          wrapRef.current?.measureInWindow((x, y, _w, h) => {
            onLongPress(messageId, { x: x + (isMine ? _w : 0), y: y + h / 2 });
          });
        }}
        style={bubbleStyle}
      >
        <ThemedText style={{ color: primaryColor }}>{text}</ThemedText>
        <View style={styles.metaRow}>
          {deliveryTransportBadgeLabel(deliveryTransport) ? (
            <ThemedText
              testID={"mesh-delivery-badge-" + messageId}
              style={[styles.meshBadge, { color: timeColor }]}
            >
              {deliveryTransportBadgeLabel(deliveryTransport)}
            </ThemedText>
          ) : null}
          <ThemedText style={[styles.timeText, { color: timeColor }]}>
            {time}
            {deliveryTicksForStatus(isMine, deliveryStatus)}
          </ThemedText>
        </View>
      </Pressable>
      <ReactionList
        reactions={reactions}
        myId={myId}
        highlightEmoji={highlightEmoji}
        onPress={(emoji) => onReactionPress(messageId, emoji)}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: {
    maxWidth: "82%",
  },
  wrapMine: {
    alignSelf: "flex-end",
    alignItems: "flex-end",
  },
  wrapTheirs: {
    alignSelf: "flex-start",
    alignItems: "flex-start",
  },
  metaRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-end",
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
});
