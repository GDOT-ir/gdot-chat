import React, { memo, useCallback, useMemo } from "react";
import { StyleSheet, View } from "react-native";

import { ChatMessageRow } from "@/components/chat/chat-message-row";
import { PeerAvatar } from "@/components/peer-avatar";
import { usePeerProfile } from "@/hooks/use-profile-photo";
import { ThemedText } from "@/components/themed-text";
import { ScalePressable } from "@/components/ui/scale-pressable";
import type { Message } from "@/lib/chat/types";

export type GroupReceiptLabel = { label: string; info: string };

export type GroupMessageRowProps = {
  item: Message;
  currentUserId: string;
  isActive: boolean;
  highlightEmoji: string | null;
  receipt?: GroupReceiptLabel;
  isReceiptExpanded: boolean;
  /** Receipt line is hidden until the user taps the message bubble. */
  isReceiptVisible: boolean;
  onToggleReceipt: (messageId: string) => void;
  onToggleReceiptVisibility: (messageId: string) => void;
  onLongPress: (messageId: string, layout: { x: number; y: number }) => void;
  onReactionPress: (messageId: string, emoji: string) => void;
  onActivatePlayback: (messageId: string) => void;
  onDeactivatePlayback: (messageId: string) => void;
  onDownloadMedia: (attachmentId: string) => void;
  onMediaError: (message: string) => void;
};

/**
 * Memoized group message row wrapper. Keeping sender header and receipt footer memoized here
 * prevents fresh inline JSX elements from breaking ChatMessageRow's React.memo check.
 */
export const GroupMessageRow = memo(function GroupMessageRow({
  item,
  currentUserId,
  isActive,
  highlightEmoji,
  receipt,
  isReceiptExpanded,
  isReceiptVisible,
  onToggleReceipt,
  onToggleReceiptVisibility,
  onLongPress,
  onReactionPress,
  onActivatePlayback,
  onDeactivatePlayback,
  onDownloadMedia,
  onMediaError,
}: GroupMessageRowProps) {
  const senderProfile = usePeerProfile(item.senderUserId);
  const handleToggleReceipt = useCallback(() => {
    onToggleReceipt(item.id);
  }, [item.id, onToggleReceipt]);

  const header = useMemo(() => {
    const showSender =
      !(item.isMine ?? item.sender === "me") &&
      item.sender !== "me" &&
      item.sender !== "System";
    if (!showSender) return null;
    const displaySender = senderProfile.displayName || item.sender;
    return (
      <View style={styles.senderRow}>
        <PeerAvatar
          testID={`group-msg-avatar-${item.id}`}
          userId={item.senderUserId}
          fallbackLabel={displaySender}
          size={20}
        />
        <ThemedText style={styles.senderLabel}>{displaySender}</ThemedText>
      </View>
    );
  }, [item.id, item.isMine, item.sender, item.senderUserId, senderProfile.displayName]);

  const handleToggleVisibility = useCallback(() => {
    onToggleReceiptVisibility(item.id);
  }, [item.id, onToggleReceiptVisibility]);
  // Receipts only exist for outgoing text, whose bubble has no tap action of its own.
  const canToggleVisibility = Boolean(receipt) && item.kind === "text";

  const footer = useMemo(() => {
    if (!receipt || !isReceiptVisible) return null;
    const alignSelf = item.isMine ? "flex-end" : "flex-start";
    return (
      <View>
        <ScalePressable
          testID={`group-receipt-${item.id}`}
          onPress={handleToggleReceipt}
        >
          <ThemedText style={[styles.receiptLabel, { alignSelf }]}>
            {receipt.label}
          </ThemedText>
        </ScalePressable>
        {isReceiptExpanded ? (
          <ThemedText
            testID={`group-receipt-info-${item.id}`}
            style={[styles.receiptInfo, { alignSelf }]}
          >
            {receipt.info}
          </ThemedText>
        ) : null}
      </View>
    );
  }, [
    handleToggleReceipt,
    isReceiptExpanded,
    isReceiptVisible,
    item.id,
    item.isMine,
    receipt,
  ]);

  if (item.sender === "System") {
    return (
      <ThemedText testID={`group-system-${item.id}`} style={styles.systemText}>
        {item.text}
      </ThemedText>
    );
  }

  return (
    <ChatMessageRow
      item={item}
      currentUserId={currentUserId}
      isActive={isActive}
      highlightEmoji={highlightEmoji}
      onLongPress={onLongPress}
      onReactionPress={onReactionPress}
      onActivatePlayback={onActivatePlayback}
      onDeactivatePlayback={onDeactivatePlayback}
      onDownloadMedia={onDownloadMedia}
      onMediaError={onMediaError}
      header={header}
      footer={footer}
      onBubblePress={canToggleVisibility ? handleToggleVisibility : undefined}
      bubbleAccessibilitySuffix={
        receipt ? [receipt.label, isReceiptExpanded ? receipt.info : ""].filter(Boolean).join(". ") : undefined
      }
    />
  );
});

const styles = StyleSheet.create({
  senderRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    marginBottom: 2,
  },
  senderLabel: {
    fontWeight: "700",
    marginBottom: 4,
    opacity: 0.8,
    fontSize: 12,
  },
  systemText: {
    textAlign: "center",
    opacity: 0.6,
  },
  receiptLabel: {
    opacity: 0.6,
    fontSize: 12,
    marginTop: 4,
  },
  receiptInfo: {
    opacity: 0.55,
    fontSize: 11,
    marginTop: 4,
  },
});
