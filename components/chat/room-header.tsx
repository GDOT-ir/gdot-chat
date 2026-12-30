import { Stack } from "expo-router";
import React, { memo, useMemo } from "react";

import { ThemedText } from "@/components/themed-text";
import { ScalePressable } from "@/components/ui/scale-pressable";
import { useColors } from "@/stores/theme-store";

import { t } from "@/lib/i18n";
export type RoomHeaderOptionsProps = {
  title: string;
  backTitle?: string;
  infoButtonLabel?: string;
  infoButtonTestID?: string;
  onPressInfo?: () => void;
};

/**
 * Memoized navigation header options shared by 1:1 ChatRoom and GroupRoom.
 */
export const RoomHeaderOptions = memo(function RoomHeaderOptions({
  title,
  backTitle = t("chats.title"),
  infoButtonLabel = "Info",
  infoButtonTestID,
  onPressInfo,
}: RoomHeaderOptionsProps) {
  const colors = useColors();

  const options = useMemo(
    () => ({
      title,
      headerBackTitle: backTitle,
      headerStyle: { backgroundColor: colors.surfaceElevated },
      headerTintColor: colors.text,
      headerShadowVisible: false,
      ...(onPressInfo
        ? {
            headerRight: () => (
              <ScalePressable testID={infoButtonTestID} onPress={onPressInfo}>
                <ThemedText style={{ color: colors.tint }}>
                  {infoButtonLabel}
                </ThemedText>
              </ScalePressable>
            ),
          }
        : {}),
    }),
    [
      backTitle,
      colors.surfaceElevated,
      colors.text,
      colors.tint,
      infoButtonLabel,
      infoButtonTestID,
      onPressInfo,
      title,
    ],
  );

  return <Stack.Screen options={options} />;
});
