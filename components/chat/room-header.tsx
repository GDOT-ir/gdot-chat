import { Stack } from "expo-router";
import React, { memo, useMemo } from "react";
import { StyleSheet, View } from "react-native";

import { PeerAvatar } from "@/components/peer-avatar";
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
  avatarUserId?: string | null;
  avatarPreviewOnly?: boolean;
  statusLabel?: string | null;
  statusOnline?: boolean;
};

/**
 * Memoized navigation header options shared by 1:1 ChatRoom and GroupRoom.
 */
export const RoomHeaderOptions = memo(function RoomHeaderOptions({
  title,
  backTitle = t("chats.title"),
  infoButtonLabel = t("room.info"),
  infoButtonTestID,
  onPressInfo,
  avatarUserId,
  avatarPreviewOnly = false,
  statusLabel,
  statusOnline = false,
}: RoomHeaderOptionsProps) {
  const colors = useColors();

  const options = useMemo(
    () => ({
      title,
      headerBackTitle: backTitle,
      headerStyle: { backgroundColor: colors.surfaceElevated },
      headerTintColor: colors.text,
      headerShadowVisible: false,
      ...(avatarUserId || statusLabel
        ? {
            headerTitle: () => (
              <View style={headerStyles.titleRow}>
                {avatarUserId ? (
                  <PeerAvatar
                    testID="room-header-avatar"
                    userId={avatarUserId}
                    fallbackLabel={title}
                    size={30}
                    previewOnly={avatarPreviewOnly}
                  />
                ) : null}
                <View style={headerStyles.titleCol}>
                  <ThemedText type="defaultSemiBold" numberOfLines={1} style={headerStyles.titleText}>
                    {title}
                  </ThemedText>
                  {statusLabel ? (
                    <View testID="room-header-status" style={headerStyles.statusRow}>
                      {statusOnline ? (
                        <View testID="room-header-online-dot" style={[headerStyles.dot, { backgroundColor: colors.success }]} />
                      ) : null}
                      <ThemedText testID="room-header-status-text" numberOfLines={1} style={[headerStyles.statusText, { color: statusOnline ? colors.success : colors.textMuted }]}>
                        {statusLabel}
                      </ThemedText>
                    </View>
                  ) : null}
                </View>
              </View>
            ),
          }
        : {}),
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
      colors.success,
      colors.text,
      colors.textMuted,
      colors.tint,
      infoButtonLabel,
      infoButtonTestID,
      onPressInfo,
      title,
      avatarUserId,
      avatarPreviewOnly,
      statusLabel,
      statusOnline,
    ],
  );

  return <Stack.Screen options={options} />;
});

const headerStyles = StyleSheet.create({
  titleRow: { flexDirection: "row", alignItems: "center", gap: 8, maxWidth: 230 },
  titleCol: { flexShrink: 1 },
  titleText: { flexShrink: 1 },
  statusRow: { flexDirection: "row", alignItems: "center", gap: 4 },
  dot: { width: 7, height: 7, borderRadius: 4 },
  statusText: { fontSize: 11, lineHeight: 14 },
});
