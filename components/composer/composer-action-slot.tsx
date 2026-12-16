import React from "react";

import {
  useDraftHasText,
  type ComposerDraftHandle,
} from "@/hooks/use-composer-draft";

import { RecordModeHint } from "./record-mode-hint";

export type ComposerActionSlotProps = {
  /** The composer draft; only its "non-blank" boolean is subscribed to here. */
  draft: ComposerDraftHandle;
  /** A voice / video recording is under way (it keeps its controls up and finishes normally). */
  recordingLive: boolean;
  /** Sending is blocked (software-key fallback, app gate, contact identity changed). */
  sendBlockMessage: string | null;
  recordHintSeen: boolean;
  onDismissRecordHint: () => void;
  recordHintTestID: string;
  /** Hold-to-record controls (rendered while the draft is empty). */
  renderRecordControls: () => React.ReactNode;
  /** Send button (rendered while the draft has text, or as the greyed-out stand-in while blocked). */
  renderSendButton: () => React.ReactNode;
};

/**
 * The morphing record / send button area. It is the only subscriber of the draft's `hasText`, so
 * the first typed character (or clearing / sending the draft) re-renders this slot alone — never
 * `ChatRoom` / `GroupRoom` and their message lists.
 */
export function ComposerActionSlot({
  draft,
  recordingLive,
  sendBlockMessage,
  recordHintSeen,
  onDismissRecordHint,
  recordHintTestID,
  renderRecordControls,
  renderSendButton,
}: ComposerActionSlotProps) {
  const hasText = useDraftHasText(draft);
  const showRecordHint =
    !recordHintSeen && !hasText && !recordingLive && !sendBlockMessage;
  // A recording already under way finishes normally (its send is then refused with the message).
  const showRecordControls = (!sendBlockMessage || recordingLive) && !hasText;

  return (
    <>
      {showRecordHint ? (
        <RecordModeHint
          onDismiss={onDismissRecordHint}
          testID={recordHintTestID}
        />
      ) : null}
      {showRecordControls ? renderRecordControls() : renderSendButton()}
    </>
  );
}
