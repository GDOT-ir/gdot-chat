/**
 * Drop-in TextInput that reports typing as user activity (idle auto-lock, round 5). Same props,
 * same ref type; import { TextInput } from here instead of react-native in screens used while
 * the app is unlocked.
 *
 * Theme defaults (round 0 UI fix): when the caller gives no `color`, `placeholderTextColor`,
 * `selectionColor` or `cursorColor`, the active app theme's tokens are used (`text`, `textMuted`,
 * `tint`). Without them Android falls back to the native DayNight theme's text color, which is
 * white in night mode even when the app draws its light theme. Defaults sit underneath the
 * caller's style and props, so an explicit color from a screen still wins.
 */
import React, { forwardRef, type ComponentRef } from "react";
import { StyleSheet, TextInput as RNTextInput, type TextInputProps } from "react-native";

import { reportUserActivity } from "@/lib/session/user-activity";
import { useColors } from "@/stores/theme-store";

type RNTextInputRef = ComponentRef<typeof RNTextInput>;

export const TextInput = forwardRef<RNTextInputRef, TextInputProps>(function ActivityTextInput(
  { onChangeText, style, placeholderTextColor, selectionColor, cursorColor, ...rest },
  ref,
) {
  const colors = useColors();
  // A caller that sets `color` anywhere in its style keeps it; otherwise the theme text color applies.
  const callerSetsColor = StyleSheet.flatten(style)?.color !== undefined;
  return (
    <RNTextInput
      ref={ref}
      {...rest}
      placeholderTextColor={placeholderTextColor ?? colors.textMuted}
      selectionColor={selectionColor ?? colors.tint}
      cursorColor={cursorColor ?? colors.tint}
      style={[callerSetsColor ? null : { color: colors.text }, style]}
      onChangeText={(text) => {
        reportUserActivity();
        onChangeText?.(text);
      }}
    />
  );
});
// eslint-disable-next-line @typescript-eslint/no-redeclare
export type TextInput = RNTextInputRef;
