/**
 * GC-15 file bubble (1:1 and groups): the original file name, its size, upload / download
 * progress, and Open / Save through the system share sheet. The share sheet gets a temporary
 * decrypted copy under the original name; it is wiped when the app locks or the message
 * disappears. The share sheet sends the app to the background, so it runs inside the bounded
 * app-lock exemption.
 */
import { Ionicons } from "@expo/vector-icons";
import * as Sharing from "expo-sharing";
import React, { useState } from "react";
import { ActivityIndicator, Pressable, StyleSheet, View } from "react-native";

import { CircularProgressRing } from "@/components/circular-progress-ring";
import { ThemedText } from "@/components/themed-text";
import { isTransferring, transferProgress, useAttachmentRow } from "@/hooks/use-attachment-row";
import { formatFileSize } from "@/lib/chat/format-file-size";
import { useAppServices } from "@/lib/services/app-services-context";
import { withExternalActivityLockExemption } from "@/lib/session/external-activity-lock-exemption";
import { useColors } from "@/stores/theme-store";
import { friendlyErrorMessage } from "@/lib/ui/friendly-error";

import { t } from "@/lib/i18n";
export const SHARE_LOCK_EXEMPTION_MS = 120_000;
export const SHARE_UNAVAILABLE_TEXT = t("bubbles.openNotAvailable");

export type FileMessageBubbleProps = {
  messageId: string;
  attachmentId?: string;
  isMine: boolean;
  fileName?: string;
  sizeBytes?: number;
  mimeType?: string;
  transferState?: string;
  onDownload: (attachmentId: string) => void;
  onError?: (message: string) => void;
};

export function FileMessageBubble({
  messageId,
  attachmentId,
  isMine,
  fileName,
  sizeBytes,
  mimeType,
  transferState,
  onDownload,
  onError,
}: FileMessageBubbleProps) {
  const colors = useColors();
  const { mediaVault } = useAppServices();
  const row = useAttachmentRow(attachmentId, transferState);
  const [opening, setOpening] = useState(false);

  const name = row?.fileName ?? fileName ?? t("composer.file");
  const size = formatFileSize(row?.plainSizeBytes ?? sizeBytes);
  const state = row?.transferState ?? transferState;
  const transferring = isTransferring(row) || state === "uploading" || state === "downloading";
  const progress = transferProgress(row);
  const needsDownload =
    !isMine && !!attachmentId && (state === "pending" || state === "failed" || state === "download_failed");
  const canOpen =
    !!row && !transferring && (row.transferState === "available" || (isMine && row.transferState === "ready"));

  const open = async () => {
    if (!row || opening) return;
    setOpening(true);
    try {
      if (!(await Sharing.isAvailableAsync())) {
        onError?.(SHARE_UNAVAILABLE_TEXT);
        return;
      }
      const uri = await mediaVault.materializeForShare(row);
      await withExternalActivityLockExemption(
        () =>
          Sharing.shareAsync(uri, {
            mimeType: row.mimeType || mimeType || "application/octet-stream",
            dialogTitle: name,
          }),
        { maxMs: SHARE_LOCK_EXEMPTION_MS },
      );
    } catch (e) {
      onError?.(friendlyErrorMessage(e, t("backupRestore.openFailed"), "file-message-bubble"));
    } finally {
      setOpening(false);
    }
  };

  const onPress = () => {
    if (needsDownload && attachmentId) {
      onDownload(attachmentId);
      return;
    }
    if (canOpen) void open();
  };

  const status = transferring
    ? state === "downloading"
      ? t("bubbles.fileDownloading", { percent: Math.round(progress * 100) })
      : t("bubbles.fileUploading", { percent: Math.round(progress * 100) })
    : needsDownload
      ? state === "pending"
        ? t("bubbles.tapToDownload")
        : t("bubbles.tapRetryDownload")
      : state === "unavailable"
        ? t("bubbles.gone")
        : state === "failed" && isMine
          ? t("bubbles.notSent")
          : t("bubbles.tapToOpen");

  const fg = isMine ? colors.onPrimary : colors.text;
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={t("bubbles.fileA11y", { name: name, size: size ? `, ${size}` : "", status: status })}
      testID={`file-bubble-${messageId}`}
      style={styles.row}
    >
      <View style={[styles.icon, { backgroundColor: isMine ? colors.overlaySubtle : colors.primary }]}>
        {transferring ? (
          <CircularProgressRing size={44} progress={progress} />
        ) : opening ? (
          <ActivityIndicator color={colors.onPrimary} />
        ) : (
          <Ionicons name={needsDownload ? "arrow-down" : "document-outline"} size={22} color={colors.onPrimary} />
        )}
      </View>
      <View style={styles.text}>
        <ThemedText style={[styles.name, { color: fg }]} numberOfLines={2} testID={`file-bubble-name-${messageId}`}>
          {name}
        </ThemedText>
        <ThemedText style={[styles.meta, { color: fg }]} testID={`file-bubble-meta-${messageId}`}>
          {size ? `${size} · ${status}` : status}
        </ThemedText>
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center", paddingHorizontal: 8, paddingVertical: 6, minWidth: 200 },
  icon: { width: 44, height: 44, borderRadius: 22, alignItems: "center", justifyContent: "center", marginEnd: 10 },
  text: { flexShrink: 1 },
  name: { fontSize: 15, fontWeight: "600" },
  meta: { fontSize: 12, opacity: 0.8, marginTop: 2 },
});
