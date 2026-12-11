/**
 * The chat composer's text box, subscribed to the draft on its own (see useComposerDraft): a
 * keystroke re-renders only this component, never the chat screen or its message list. Same
 * props as the activity-reporting TextInput, minus value / onChangeText.
 */
import React, { forwardRef, memo } from "react";
import type { TextInputProps } from "react-native";

import { TextInput } from "@/components/ui/activity-text-input";
import { useDraftText, type ComposerDraftHandle } from "@/hooks/use-composer-draft";

export type ComposerDraftInputProps = Omit<TextInputProps, "value" | "onChangeText"> & {
  draft: ComposerDraftHandle;
  onChangeDraft: (text: string) => void;
};

export const ComposerDraftInput = memo(
  forwardRef<TextInput, ComposerDraftInputProps>(function ComposerDraftInput(
    { draft, onChangeDraft, ...rest },
    ref,
  ) {
    const value = useDraftText(draft);
    return <TextInput ref={ref} {...rest} value={value} onChangeText={onChangeDraft} />;
  }),
);
