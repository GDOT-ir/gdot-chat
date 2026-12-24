import React, { memo, useCallback } from "react";
import { StyleSheet, View } from "react-native";

import { AttachmentButton } from "@/components/composer/attachment-button";
import { AttachmentMenu } from "@/components/composer/attachment-menu";
import { BleMediaSpeedupModal } from "@/components/mesh/ble-media-speedup-modal";
import { useAttachmentSender } from "@/hooks/use-attachment-sender";
import { useMeshBleSpeedup } from "@/hooks/use-mesh-ble-speedup";
import { useColors } from "@/stores/theme-store";

export type ComposerAttachmentControlsProps = {
  mode: "direct" | "group";
  conversationId: string;
  recordingLive: boolean;
  sendBlockMessage: string | null;
  attachTestID: string;
  attachPrefix: string;
  onError: (message: string) => void;
  onProgress: () => void;
};

/**
 * Memoized attachment button, picker modal, and BLE speedup prompt.
 * Owns menu/modal state locally so opening or updating them never re-renders the text input or record controls.
 */
export const ComposerAttachmentControls = memo(function ComposerAttachmentControls({
  mode,
  conversationId,
  recordingLive,
  sendBlockMessage,
  attachTestID,
  attachPrefix,
  onError,
  onProgress,
}: ComposerAttachmentControlsProps) {
  const colors = useColors();
  const bleSpeedup = useMeshBleSpeedup();
  const attachmentSender = useAttachmentSender({
    conversationId,
    ...(mode === "group" ? { groupId: conversationId } : {}),
    blockedMessage: sendBlockMessage,
    onError,
    onProgress,
  });

  const handleAttachmentSelect = useCallback(
    (source: Parameters<typeof attachmentSender.choose>[0]) =>
      bleSpeedup.runOrPrompt(() => attachmentSender.choose(source)),
    [attachmentSender, bleSpeedup],
  );

  const handlePairAndUpgrade = useCallback(() => {
    void bleSpeedup.onPairAndUpgrade();
  }, [bleSpeedup]);

  return (
    <>
      {!recordingLive ? (
        <View style={styles.attachSlot}>
          <AttachmentButton
            onPress={attachmentSender.openMenu}
            busy={attachmentSender.busy}
            disabled={!!sendBlockMessage}
            disabledReason={sendBlockMessage ?? undefined}
            color={colors.surfaceElevated}
            iconColor={colors.textMuted}
            testID={attachTestID}
          />
        </View>
      ) : null}
      <AttachmentMenu
        visible={attachmentSender.menuVisible}
        onSelect={handleAttachmentSelect}
        onClose={attachmentSender.closeMenu}
        testIDPrefix={attachPrefix}
      />
      <BleMediaSpeedupModal
        visible={bleSpeedup.visible}
        peerLabel={bleSpeedup.peerLabel}
        pairing={bleSpeedup.pairing}
        onPairAndUpgrade={handlePairAndUpgrade}
        onContinueBle={bleSpeedup.onContinueBle}
      />
    </>
  );
});

const styles = StyleSheet.create({
  attachSlot: {
    marginRight: 52,
  },
});
