import * as Haptics from "expo-haptics";
import { useRef, type ComponentRef } from "react";
import { Pressable, StyleSheet, View, type ViewStyle } from "react-native";

import { BubbleMetaRow } from "@/components/reactions/bubble-meta-row";
import { ReactionList } from "@/components/reactions/reaction-list";
import type { Reaction } from "@/components/reactions/types";
import { ThemedText } from "@/components/themed-text";

export type TextMessageBubbleProps = {
  messageId: string;
  text: string;
  time: string;
  isMine: boolean;
  primaryColor: string;
  timeColor: string;
  /** Outgoing delivery status: pending / uploading / sending / sent / delivered / read / failed. */
  deliveryStatus?: string;
  /** Round 8: transport used for delivery ("server" | "mesh"). */
  deliveryTransport?: "server" | "mesh";
  /** Theme-derived high-contrast color for seen/read double-ticks. */
  readTickColor?: string;
  /** Theme-derived high-contrast color for failed send marker. */
  failedTickColor?: string;
  bubbleStyle: ViewStyle[];
  reactions: Reaction[];
  myId: string;
  highlightEmoji?: string | null;
  onLongPress: (messageId: string, layout: { x: number; y: number }) => void;
  /** Tap on the text bubble (group receipt toggle). Long-press is unaffected. */
  onPress?: (messageId: string) => void;
  /** Extra text appended to the bubble's screen-reader label (e.g. hidden receipt). */
  accessibilitySuffix?: string;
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
  readTickColor,
  failedTickColor,
  bubbleStyle,
  reactions,
  myId,
  highlightEmoji,
  onLongPress,
  onPress,
  accessibilitySuffix,
  onReactionPress,
}: TextMessageBubbleProps) {
  const wrapRef = useRef<ComponentRef<typeof View>>(null);

  return (
    <View
      testID={"message-bubble-" + messageId}
      style={[styles.wrap, isMine ? styles.wrapMine : styles.wrapTheirs]}
    >
      <Pressable
        ref={wrapRef}
        delayLongPress={300}
        onPress={onPress ? () => onPress(messageId) : undefined}
        accessibilityLabel={
          accessibilitySuffix ? `${text}. ${accessibilitySuffix}` : undefined
        }
        onLongPress={() => {
          void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
          wrapRef.current?.measureInWindow((x, y, _w, h) => {
            onLongPress(messageId, { x: x + (isMine ? _w : 0), y: y + h / 2 });
          });
        }}
        style={bubbleStyle}
      >
        <ThemedText style={{ color: primaryColor }}>{text}</ThemedText>
        <BubbleMetaRow
          messageId={messageId}
          time={time}
          isMine={isMine}
          timeColor={timeColor}
          deliveryStatus={deliveryStatus}
          deliveryTransport={deliveryTransport}
          readTickColor={readTickColor}
          failedTickColor={failedTickColor}
        />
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
});
