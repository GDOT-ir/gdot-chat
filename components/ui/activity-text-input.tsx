/**
 * Drop-in TextInput that reports typing as user activity (idle auto-lock, round 5). Same props,
 * same ref type; import { TextInput } from here instead of react-native in screens used while
 * the app is unlocked.
 */
import React, { forwardRef } from "react";
import { TextInput as RNTextInput, type TextInputProps } from "react-native";

import { reportUserActivity } from "@/lib/session/user-activity";

export const TextInput = forwardRef<RNTextInput, TextInputProps>(function ActivityTextInput({ onChangeText, ...rest }, ref) {
  return (
    <RNTextInput
      ref={ref}
      {...rest}
      onChangeText={(text) => {
        reportUserActivity();
        onChangeText?.(text);
      }}
    />
  );
});
// eslint-disable-next-line @typescript-eslint/no-redeclare
export type TextInput = RNTextInput;
