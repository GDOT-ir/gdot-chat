import React, { useMemo } from "react";
import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  View,
  type ViewStyle,
} from "react-native";

import { FileMessageBubble } from "@/components/file-message-bubble";
import { ImageMessageBubble } from "@/components/image-message-bubble";
import { BubbleMetaRow } from "@/components/reactions/bubble-meta-row";
import { effectiveDeliveryStatus } from "@/components/reactions/delivery-status";
import { TextMessageBubble } from "@/components/reactions/text-message-bubble";
import { ThemedText } from "@/components/themed-text";
import {
  VIDEO_BUBBLE_PLAY_SCALE,
  VIDEO_BUBBLE_SIZE,
  VideoMessageBubble,
} from "@/components/video-message-bubble";
import { VoiceMessageBubble } from "@/components/voice-message-bubble";
import { formatMediaDuration } from "@/lib/chat/format-duration";
import { bubbleMetaColorsFor, bubbleTickColorsFor } from "@/lib/ui/bubble-meta-colors";
import type { Message } from "@/lib/chat/types";
import { useColors } from "@/stores/theme-store";

import { t } from "@/lib/i18n";
const VIDEO_BUBBLE_PLAYING_MIN_HEIGHT = Math.max(
  160,
  Math.ceil(VIDEO_BUBBLE_SIZE * VIDEO_BUBBLE_PLAY_SCALE) + 28,
);

export type ChatMessageRowProps = {
  item: Message;
  currentUserId: string;
  /** Whether this row's media is the active playback target. */
  isActive: boolean;
  highlightEmoji?: string | null;
  onLongPress: (messageId: string, layout: { x: number; y: number }) => void;
  onReactionPress: (messageId: string, emoji: string) => void;
  onActivatePlayback: (messageId: string) => void;
  onDeactivatePlayback: (messageId: string) => void;
  onDownloadMedia: (attachmentId: string) => void;
  /** Errors from opening a file (share sheet unavailable, decrypt failed…). */
  onMediaError?: (message: string) => void;
  /** Optional footer under the bubble (e.g. group receipt aggregate). */
  footer?: React.ReactNode;
  /** Optional label above bubble (e.g. group sender name). */
  header?: React.ReactNode;
  /** Tap on a text bubble (group receipt toggle). */
  onBubblePress?: (messageId: string) => void;
  /** Extra screen-reader text for a text bubble. */
  bubbleAccessibilitySuffix?: string;
  /** Whether to display outgoing "read" receipts as seen (default true; false when mutual read receipts are off). */
  showReadReceipts?: boolean;
};

function ChatMessageRowImpl({
  item,
  currentUserId,
  isActive,
  highlightEmoji = null,
  onLongPress,
  onReactionPress,
  onActivatePlayback,
  onDeactivatePlayback,
  onDownloadMedia,
  onMediaError,
  footer,
  header,
  onBubblePress,
  bubbleAccessibilitySuffix,
  showReadReceipts = true,
}: ChatMessageRowProps) {
  const colors = useColors();
  const metaColors = useMemo(() => bubbleMetaColorsFor(colors), [colors]);
  const tickColors = useMemo(() => bubbleTickColorsFor(colors), [colors]);

  if (item.system) {
    return (
      <View style={styles.systemRow} testID={`system-line-${item.id}`}>
        <ThemedText style={[styles.systemText, { color: colors.textMuted }]}>{item.text}</ThemedText>
      </View>
    );
  }

  const isMyVideo = item.kind === "video" && item.sender === "me";
  const isMyVoice = item.kind === "voice" && item.sender === "me";
  const isMediaBubble = item.kind === "video" || item.kind === "voice" || item.kind === "image";
  const bubbleBg = isMediaBubble
    ? "transparent"
    : item.sender === "me"
      ? colors.primary
      : colors.surfaceElevated;
  const primaryColor =
    item.sender === "me" && !isMediaBubble ? colors.onPrimary : colors.text;
  // Timestamps, delivery ticks and media durations: theme-derived, ≥ 4.5:1 against the bubble
  // (text) or the chat background (transparent voice/video bubbles). Same in 1:1 and groups.
  const timeColor = isMediaBubble
    ? metaColors.media
    : item.sender === "me"
      ? metaColors.sent
      : metaColors.received;
  const isMine = item.isMine ?? item.sender === "me";
  const displayDeliveryStatus = effectiveDeliveryStatus(
    item.deliveryStatus,
    showReadReceipts,
  );
  const bubbleAlign: ViewStyle[] = [
    styles.messageBubble,
    item.sender === "me" ? styles.myMessage : styles.theirMessage,
  ];

  if (item.kind === "text") {
    return (
      <View>
        {header}
        <TextMessageBubble
          messageId={item.id}
          text={item.text ?? ""}
          time={item.time}
          isMine={isMine}
          deliveryStatus={displayDeliveryStatus}
          deliveryTransport={item.deliveryTransport}
          readTickColor={tickColors.sentRead}
          failedTickColor={tickColors.sentFailed}
          primaryColor={primaryColor}
          timeColor={timeColor}
          bubbleStyle={[
            ...bubbleAlign,
            {
              backgroundColor: bubbleBg,
              borderWidth: item.sender === "me" ? 0 : 1,
              borderColor: colors.surfaceBorder,
            },
          ]}
          reactions={item.reactions ?? []}
          myId={currentUserId}
          highlightEmoji={highlightEmoji}
          onLongPress={onLongPress}
          onPress={onBubblePress}
          accessibilitySuffix={bubbleAccessibilitySuffix}
          onReactionPress={onReactionPress}
        />
        {footer}
      </View>
    );
  }

  return (
    <View>
      {header}
      <View
        style={[
          ...bubbleAlign,
          isMyVideo && styles.myVideoBubble,
          item.kind === "video" && styles.videoMessageBubble,
          isMyVoice && styles.myVoiceBubble,
          {
            backgroundColor: bubbleBg,
            borderWidth: item.sender === "me" || isMediaBubble ? 0 : 1,
            borderColor: colors.surfaceBorder,
          },
        ]}
      >
        {item.kind === "voice" && (item.mediaUri || (item.encryptedPlayback && item.attachmentId)) ? (
          <VoiceMessageBubble
            uri={item.mediaUri}
            attachmentId={item.attachmentId}
            encrypted={!!item.encryptedPlayback}
            seed={item.id}
            durationMs={item.durationMs}
            isMine={item.isMine ?? item.sender === "me"}
            isActive={isActive}
            onActivate={() => onActivatePlayback(item.id)}
            onDeactivate={() => onDeactivatePlayback(item.id)}
          />
        ) : null}
        {item.kind === "video" && (item.mediaUri || (item.encryptedPlayback && item.attachmentId)) ? (
          <View
            style={[
              styles.videoBubbleWrap,
              isActive && styles.videoBubbleWrapPlaying,
            ]}
          >
            <VideoMessageBubble
              uri={item.mediaUri}
              attachmentId={item.attachmentId}
              encrypted={!!item.encryptedPlayback}
              isMine={item.sender === "me"}
              durationMs={item.durationMs}
              isActive={isActive}
              onActivate={() => onActivatePlayback(item.id)}
              onDeactivate={() => onDeactivatePlayback(item.id)}
            />
          </View>
        ) : null}
        {item.kind === "image" ? (
          <ImageMessageBubble
            messageId={item.id}
            attachmentId={item.attachmentId}
            isMine={item.isMine ?? item.sender === "me"}
            thumbnail={item.thumbnail}
            width={item.width}
            height={item.height}
            fileName={item.fileName}
            transferState={item.transferState}
            onDownload={onDownloadMedia}
          />
        ) : null}
        {item.kind === "file" ? (
          <FileMessageBubble
            messageId={item.id}
            attachmentId={item.attachmentId}
            isMine={item.isMine ?? item.sender === "me"}
            fileName={item.fileName}
            sizeBytes={item.sizeBytes}
            mimeType={item.mimeType}
            transferState={item.transferState}
            onDownload={onDownloadMedia}
            onError={onMediaError}
          />
        ) : null}
        {(item.kind === "video" || item.kind === "voice") && !item.mediaUri && !item.encryptedPlayback ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={
              item.transferState === "uploading"
                ? t("bubbles.uploadingMedia")
                : item.transferState === "downloading"
                  ? t("bubbles.downloadingMedia")
                  : item.transferState === "unavailable"
                    ? t("bubbles.mediaGone")
                    : t("bubbles.downloadMedia")
            }
            testID={`media-transfer-${item.id}`}
            disabled={item.transferState === "unavailable"}
            onPress={() => {
              if (!item.attachmentId) return;
              if (
                item.transferState === "uploading" ||
                item.transferState === "downloading"
              ) {
                return;
              }
              onDownloadMedia(item.attachmentId);
            }}
            style={styles.mediaTransferCard}
          >
            {(item.transferState === "uploading" ||
              item.transferState === "downloading") && (
              <ActivityIndicator color={colors.primary} />
            )}
            <ThemedText style={{ color: colors.text }}>
              {item.deliveryStatus === "waiting_for_peer_key" || item.deliveryStatus === "waiting_for_group_key"
                ? t("bubbles.waitingSecurely")
                : item.transferState === "uploading"
                ? t("bubbles.uploading")
                : item.transferState === "downloading"
                  ? t("bubbles.downloading")
                  : item.transferState === "unavailable"
                    ? t("bubbles.gone")
                    : item.transferState === "failed" ||
                        item.transferState === "download_failed"
                      ? t("bubbles.tapRetryDownload")
                      : item.kind === "voice"
                      ? t("bubbles.voiceTapDownload")
                      : t("bubbles.videoTapDownload")}
            </ThemedText>
            {item.durationMs ? (
              <ThemedText style={[styles.timeText, { color: timeColor }]}>
                {formatMediaDuration(item.durationMs)}
              </ThemedText>
            ) : null}
          </Pressable>
        ) : null}
        <BubbleMetaRow
          messageId={item.id}
          time={item.time}
          isMine={isMine}
          timeColor={timeColor}
          deliveryStatus={displayDeliveryStatus}
          deliveryTransport={item.deliveryTransport}
          readTickColor={isMediaBubble ? tickColors.mediaRead : tickColors.sentRead}
          failedTickColor={isMediaBubble ? tickColors.mediaFailed : tickColors.sentFailed}
        />
      </View>
      {footer}
    </View>
  );
}


export const ChatMessageRow = React.memo(ChatMessageRowImpl);
ChatMessageRow.displayName = "ChatMessageRow";

const styles = StyleSheet.create({
  systemRow: { alignItems: "center", paddingVertical: 6, paddingHorizontal: 24 },
  systemText: { fontSize: 12, textAlign: "center" },
  myVideoBubble: {
    paddingHorizontal: 4,
    paddingTop: 4,
    paddingBottom: 6,
    overflow: "visible",
  },
  videoMessageBubble: {
    overflow: "visible",
  },
  myVoiceBubble: {
    paddingHorizontal: 2,
    paddingTop: 2,
    paddingBottom: 4,
    backgroundColor: "transparent",
    overflow: "visible",
  },
  messageBubble: {
    padding: 4,
    borderRadius: 10,
    maxWidth: "80%",
  },
  myMessage: {
    alignSelf: "flex-end",
    borderBottomRightRadius: 4,
  },
  theirMessage: {
    alignSelf: "flex-start",
    borderBottomLeftRadius: 4,
  },
  timeText: {
    fontSize: 10,
    alignSelf: "flex-end",
    marginTop: 4,
  },
  videoBubbleWrap: {
    marginBottom: 12,
    alignItems: "center",
    backgroundColor: "transparent",
    overflow: "visible",
    minHeight: VIDEO_BUBBLE_SIZE + 16,
  },
  videoBubbleWrapPlaying: {
    minHeight: VIDEO_BUBBLE_PLAYING_MIN_HEIGHT,
    marginVertical: 40,
  },
  mediaTransferCard: {
    minWidth: 160,
    maxWidth: 240,
    padding: 12,
    gap: 8,
    borderRadius: 12,
    alignItems: "flex-start",
  },
});
