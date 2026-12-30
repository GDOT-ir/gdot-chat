import { listDrawDistance, useLighterMode } from "@/lib/ui/lighter-mode";
import { Stack, useRouter } from "expo-router";
import React, { useMemo, useState } from "react";
import { FlashList } from "@shopify/flash-list";
import { ActivityIndicator, StyleSheet, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

import { PeerAvatar } from "@/components/peer-avatar";
import { ThemedText } from "@/components/themed-text";
import { ScalePressable } from "@/components/ui/scale-pressable";
import type { AppColorScheme } from "@/constants/theme";
import { GroupInviteBanner } from "@/components/chat/group-invite-banner";
import { useGroupInvites } from "@/hooks/use-group-invites";
import { useMessageRequests } from "@/hooks/use-message-requests";
import { formatConversationTime } from "@/lib/chat/format-conversation-time";
import {
  formatMessageRequestPreview,
  type GroupedMessageRequest,
} from "@/lib/chat/message-requests";
import { useColors } from "@/stores/theme-store";

import { t } from "@/lib/i18n";
export default function MessageRequestsScreen() {
  const { lighterInterface } = useLighterMode();
  const colors = useColors();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const router = useRouter();
  const {
    groupedRequests,
    loading,
    acceptSender,
    rejectSender,
    blockSender,
  } = useMessageRequests();
  const {
    pendingGroups,
    loading: groupInvitesLoading,
    acceptGroup,
    leaveGroup,
    leaveAndBlockGroup,
  } = useGroupInvites();
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const onAccept = async (group: GroupedMessageRequest) => {
    setBusyKey(group.senderKey);
    try {
      const conv = await acceptSender(group);
      if (conv) {
        router.push({
          pathname: "/ChatRoom",
          params: {
            id: conv.id,
            name: conv.peerUsername || group.displayName,
          },
        });
      }
    } finally {
      setBusyKey(null);
    }
  };

  const onReject = async (group: GroupedMessageRequest) => {
    setBusyKey(group.senderKey);
    try {
      await rejectSender(group);
    } finally {
      setBusyKey(null);
    }
  };

  const onBlock = async (group: GroupedMessageRequest) => {
    setBusyKey(group.senderKey);
    try {
      await blockSender(group);
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <SafeAreaView
      testID="message-requests-screen"
      style={styles.container}
      edges={["bottom"]}
    >
      <Stack.Screen
        options={{
          title: t("requests.title"),
          headerStyle: { backgroundColor: colors.surfaceElevated },
          headerTintColor: colors.text,
          headerShadowVisible: false,
        }}
      />
      {loading || groupInvitesLoading ? (
        <View style={styles.center}>
          <ActivityIndicator color={colors.tint} />
        </View>
      ) : (
        <FlashList
          drawDistance={listDrawDistance(lighterInterface)}
          data={groupedRequests}
          keyExtractor={(item) => item.senderKey}
          contentContainerStyle={styles.list}
          ListHeaderComponent={
            pendingGroups.length > 0 ? (
              <View>
                {pendingGroups.map((g) => {
                  const key = `group:${g.id}`;
                  const busy = busyKey === key;
                  return (
                    <GroupInviteBanner
                      key={g.id}
                      invitedByUserId={g.invitedByUserId}
                      busy={busy}
                      onAccept={() => {
                        setBusyKey(key);
                        void acceptGroup(g.id)
                          .then(() =>
                            router.push({
                              pathname: "/GroupRoom" as never,
                              params: { id: g.id, name: `Group ${g.id.slice(0, 8)}` },
                            }),
                          )
                          .finally(() => setBusyKey(null));
                      }}
                      onLeave={() => {
                        setBusyKey(key);
                        void leaveGroup(g.id).finally(() => setBusyKey(null));
                      }}
                      onLeaveAndBlock={() => {
                        setBusyKey(key);
                        void leaveAndBlockGroup(g.id, g.invitedByUserId).finally(() => setBusyKey(null));
                      }}
                    />
                  );
                })}
              </View>
            ) : undefined
          }
          ListEmptyComponent={
            pendingGroups.length > 0 ? undefined :
            <View style={styles.emptyWrap}>
              <ThemedText
                type="defaultSemiBold"
                lightColor={colors.text}
                darkColor={colors.text}
              >
                {t("requests.none")}
              </ThemedText>
              <ThemedText
                style={styles.emptySub}
                lightColor={colors.textMuted}
                darkColor={colors.textMuted}
              >
                {t("requests.explainer")}
              </ThemedText>
            </View>
          }
          renderItem={({ item }) => {
            const busy = busyKey === item.senderKey;
            return (
              <View
                testID={`message-request-row-${item.senderKey}`}
                style={styles.row}
              >
                <View style={styles.rowHeader}>
                  <PeerAvatar
                    testID={`message-request-avatar-${item.senderKey}`}
                    userId={item.senderUserId}
                    fallbackLabel={item.displayName}
                    size={36}
                    previewOnly
                  />
                  <ThemedText
                    type="defaultSemiBold"
                    numberOfLines={1}
                    style={styles.name}
                    lightColor={colors.text}
                    darkColor={colors.text}
                  >
                    {item.displayName}
                  </ThemedText>
                  <ThemedText
                    style={styles.time}
                    lightColor={colors.textMuted}
                    darkColor={colors.textMuted}
                  >
                    {formatConversationTime(item.latestAt)}
                  </ThemedText>
                </View>
                <ThemedText
                  style={styles.preview}
                  lightColor={colors.textSecondary}
                  darkColor={colors.textSecondary}
                >
                  {formatMessageRequestPreview(item.count)}
                </ThemedText>
                <View style={styles.actions}>
                  <ScalePressable
                    testID={`request-accept-${item.senderKey}`}
                    contentStyle={styles.btnContent}
                    accessibilityRole="button"
                    style={[styles.btn, styles.acceptBtn]}
                    disabled={busy}
                    onPress={() => void onAccept(item)}
                  >
                    <ThemedText
                      testID={`request-accept-label-${item.senderKey}`}
                      numberOfLines={1}
                      style={styles.acceptText}
                      lightColor={colors.onPrimary}
                      darkColor={colors.onPrimary}
                    >
                      {t("requests.accept")}
                    </ThemedText>
                  </ScalePressable>
                  <ScalePressable
                    testID={`request-reject-${item.senderKey}`}
                    contentStyle={styles.btnContent}
                    accessibilityRole="button"
                    style={[styles.btn, styles.rejectBtn]}
                    disabled={busy}
                    onPress={() => void onReject(item)}
                  >
                    <ThemedText
                      testID={`request-reject-label-${item.senderKey}`}
                      numberOfLines={1}
                      style={styles.rejectText}
                      lightColor={colors.text}
                      darkColor={colors.text}
                    >
                      {t("requests.reject")}
                    </ThemedText>
                  </ScalePressable>
                  <ScalePressable
                    testID={`request-block-${item.senderKey}`}
                    contentStyle={styles.btnContent}
                    accessibilityRole="button"
                    style={[styles.btn, styles.blockBtn]}
                    disabled={busy}
                    onPress={() => void onBlock(item)}
                  >
                    <ThemedText
                      testID={`request-block-label-${item.senderKey}`}
                      numberOfLines={1}
                      style={styles.blockText}
                      lightColor={colors.error}
                      darkColor={colors.error}
                    >
                      {t("requests.block")}
                    </ThemedText>
                  </ScalePressable>
                </View>
              </View>
            );
          }}
        />
      )}
    </SafeAreaView>
  );
}

const createStyles = (colors: AppColorScheme) =>
  StyleSheet.create({
    container: {
      flex: 1,
      backgroundColor: colors.background,
    },
    center: {
      flex: 1,
      alignItems: "center",
      justifyContent: "center",
    },
    list: {
      padding: 16,
      gap: 12,
    },
    emptyWrap: {
      marginTop: 32,
      padding: 20,
      borderRadius: 18,
      borderWidth: 1,
      borderColor: colors.surfaceBorder,
      backgroundColor: colors.surfaceElevated,
      gap: 8,
    },
    emptySub: {
      fontSize: 13,
      lineHeight: 19,
    },
    row: {
      padding: 14,
      borderRadius: 18,
      borderWidth: 1,
      borderColor: colors.surfaceBorder,
      backgroundColor: colors.surfaceElevated,
      gap: 8,
    },
    rowHeader: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      gap: 8,
    },
    name: {
      flex: 1,
      fontSize: 16,
    },
    time: {
      fontSize: 12,
    },
    preview: {
      fontSize: 13,
    },
    actions: {
      flexDirection: "row",
      gap: 10,
      marginTop: 4,
    },
    btn: {
      flex: 1,
      minHeight: 44,
      alignItems: "center",
      justifyContent: "center",
      paddingVertical: 11,
      paddingHorizontal: 10,
      borderRadius: 12,
      borderWidth: 1,
    },
    btnContent: {
      alignItems: "center",
      justifyContent: "center",
    },
    acceptBtn: {
      backgroundColor: colors.primary,
      borderColor: colors.primary,
    },
    acceptText: {
      fontSize: 14,
      lineHeight: 18,
      fontWeight: "700",
      textAlign: "center",
      includeFontPadding: false,
    },
    rejectBtn: {
      backgroundColor: colors.surface,
      borderColor: colors.surfaceBorder,
    },
    rejectText: {
      fontSize: 14,
      lineHeight: 18,
      fontWeight: "700",
      textAlign: "center",
      includeFontPadding: false,
    },
    blockBtn: {
      backgroundColor: colors.errorSurface,
      borderColor: colors.errorBorder,
    },
    blockText: {
      fontSize: 14,
      lineHeight: 18,
      fontWeight: "700",
      textAlign: "center",
      includeFontPadding: false,
    },
  });
