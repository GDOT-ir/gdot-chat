/**
 * GC-15 photo bubble (1:1 and groups): the encrypted preview right away, a progress ring while it
 * uploads / downloads, the full photo once it is here, and a fullscreen viewer on tap.
 * The photo is decrypted in memory into a data URI (no plaintext file) and dropped when the app
 * locks or the bubble leaves the screen.
 */
import type { AppColorScheme } from "@/constants/theme";
import { Ionicons } from "@expo/vector-icons";
import React, { useEffect, useMemo, useState } from "react";
import { Image } from "expo-image";
import { Pressable, StyleSheet, View } from "react-native";

import { CircularProgressRing } from "@/components/circular-progress-ring";
import { ImageViewerModal } from "@/components/image-viewer-modal";
import { ThemedText } from "@/components/themed-text";
import { isTransferring, transferProgress, useAttachmentRow } from "@/hooks/use-attachment-row";
import type { LocalAttachment } from "@/lib/db/types";
import { useAppServices } from "@/lib/services/app-services-context";
import { useColors } from "@/stores/theme-store";

import { t } from "@/lib/i18n";
export const IMAGE_BUBBLE_MAX_WIDTH = 240;
export const IMAGE_BUBBLE_MAX_HEIGHT = 300;
export const IMAGE_BUBBLE_MIN_SIDE = 120;

/** Bytes → base64 in slices (a whole photo through one String.fromCharCode would overflow). */
export function bytesToDataUri(bytes: Uint8Array, mime: string): string {
  let binary = "";
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + step)));
  }
  return `data:${mime};base64,${btoa(binary)}`;
}

export function imageBubbleSize(width?: number, height?: number): { width: number; height: number } {
  if (!width || !height || width <= 0 || height <= 0) {
    return { width: IMAGE_BUBBLE_MAX_WIDTH, height: Math.round(IMAGE_BUBBLE_MAX_WIDTH * 0.75) };
  }
  const scale = Math.min(IMAGE_BUBBLE_MAX_WIDTH / width, IMAGE_BUBBLE_MAX_HEIGHT / height);
  return {
    width: Math.max(IMAGE_BUBBLE_MIN_SIDE, Math.round(width * scale)),
    height: Math.max(IMAGE_BUBBLE_MIN_SIDE, Math.round(height * scale)),
  };
}

function isAtRest(row: LocalAttachment): boolean {
  return !!(row.atRestEncrypted || row.localUri?.endsWith(".genc"));
}

export type ImageMessageBubbleProps = {
  messageId: string;
  attachmentId?: string;
  isMine: boolean;
  /** From the message list: preview, size and state before the row is read. */
  thumbnail?: Uint8Array;
  width?: number;
  height?: number;
  fileName?: string;
  transferState?: string;
  onDownload: (attachmentId: string) => void;
};

export function ImageMessageBubble({
  messageId,
  attachmentId,
  isMine,
  thumbnail,
  width,
  height,
  fileName,
  transferState,
  onDownload,
}: ImageMessageBubbleProps) {
  const colors = useColors();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const { mediaVault } = useAppServices();
  const row = useAttachmentRow(attachmentId, transferState);
  const [fullUri, setFullUri] = useState<string | null>(null);
  const [viewerOpen, setViewerOpen] = useState(false);

  const thumbBytes = row?.thumbnail ?? thumbnail;
  const thumbUri = useMemo(
    () => (thumbBytes && thumbBytes.byteLength > 0 ? bytesToDataUri(thumbBytes, "image/jpeg") : null),
    [thumbBytes],
  );
  const size = imageBubbleSize(row?.width ?? width, row?.height ?? height);
  const state = row?.transferState ?? transferState;
  const ready = !!row && (row.transferState === "available" || (isMine && row.transferState !== "failed" && row.transferState !== "unavailable"));
  const rowKey = row ? `${row.attachmentId}:${row.localUri ?? ""}:${row.atRestEncrypted ? 1 : 0}` : "";

  useEffect(() => {
    if (!row || !ready) return;
    let cancelled = false;
    (async () => {
      try {
        if (isAtRest(row)) {
          const plain = await mediaVault.readPlaintext(row);
          if (!cancelled) setFullUri(bytesToDataUri(plain, row.mimeType || "image/jpeg"));
        } else if (isMine && row.localUri) {
          // Still uploading: the cleaned JPEG in the app cache (deleted once it is stored encrypted).
          setFullUri(row.localUri);
        }
      } catch {
        if (!cancelled) setFullUri(null);
      }
    })();
    return () => {
      cancelled = true;
    };
    // rowKey captures the parts of the row that change the bytes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rowKey, ready, isMine, mediaVault]);

  const activeFullUri = row && ready ? fullUri : null;
  const activeViewerOpen = row ? viewerOpen : false;
  const transferring = isTransferring(row ?? (state ? { transferState: state as LocalAttachment["transferState"] } : null));
  const progress = transferProgress(row);
  const needsDownload =
    !isMine && !!attachmentId && (state === "pending" || state === "failed" || state === "download_failed");
  const shown = activeFullUri ?? thumbUri;

  const onPress = () => {
    if (needsDownload && attachmentId) {
      onDownload(attachmentId);
      return;
    }
    if (activeFullUri) setViewerOpen(true);
  };

  return (
    <View>
      <Pressable
        onPress={onPress}
        accessibilityRole="imagebutton"
        accessibilityLabel={
          state === "unavailable" ? t("bubbles.photoGone") : needsDownload ? t("bubbles.photoTapDownload") : transferring ? t("bubbles.photoTransferring") : t("bubbles.photoTapOpen")
        }
        testID={`image-bubble-${messageId}`}
        style={[styles.frame, size, { backgroundColor: colors.surfaceElevated }]}
      >
        {shown ? (
          <Image
            source={{ uri: shown }}
            style={StyleSheet.absoluteFill}
            contentFit="cover"
            cachePolicy="memory"
            blurRadius={activeFullUri ? 0 : 6}
            testID={activeFullUri ? `image-bubble-full-${messageId}` : `image-bubble-thumb-${messageId}`}
          />
        ) : (
          <Ionicons name="image-outline" size={40} color={colors.textMuted} />
        )}
        {transferring ? (
          <View style={styles.overlay} testID={`image-bubble-progress-${messageId}`}>
            <CircularProgressRing size={48} progress={progress} />
          </View>
        ) : needsDownload ? (
          <View style={styles.overlay} testID={`image-bubble-download-${messageId}`}>
            <View style={styles.badge}>
              <Ionicons name="arrow-down" size={24} color={colors.mediaText} />
            </View>
          </View>
        ) : state === "unavailable" ? (
          <View style={styles.overlay} testID={"image-bubble-unavailable-" + messageId}>
            <ThemedText style={styles.failText}>{t("bubbles.gone")}</ThemedText>
          </View>
        ) : state === "failed" && isMine ? (
          <View style={styles.overlay}>
            <ThemedText style={styles.failText}>{t("bubbles.notSent")}</ThemedText>
          </View>
        ) : null}
      </Pressable>
      <ImageViewerModal
        uri={activeViewerOpen ? activeFullUri : null}
        title={fileName}
        onClose={() => setViewerOpen(false)}
        testID={`image-viewer-${messageId}`}
      />
    </View>
  );
}

const createStyles = (colors: AppColorScheme) => StyleSheet.create({
  frame: {
    borderRadius: 12,
    overflow: "hidden",
    alignItems: "center",
    justifyContent: "center",
  },
  overlay: {
    ...StyleSheet.absoluteFill,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: colors.overlaySubtle,
  },
  badge: {
    width: 48,
    height: 48,
    borderRadius: 24,
    backgroundColor: colors.mediaOverlay,
    alignItems: "center",
    justifyContent: "center",
  },
  failText: { color: colors.mediaText, fontWeight: "600" },
});
