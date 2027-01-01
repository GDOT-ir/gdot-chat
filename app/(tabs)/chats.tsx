import { listDrawDistance, useLighterMode } from "@/lib/ui/lighter-mode";
import { useRouter } from "expo-router";
import React, { useMemo, useState } from "react";
import { ActivityIndicator, StyleSheet, View } from "react-native";
import { FlashList } from "@shopify/flash-list";
import { SafeAreaView } from "react-native-safe-area-context";

import { DevicePendingBanner } from "@/components/identity/device-pending-banner";
import { RemovalCosignBanner } from "@/components/identity/removal-cosign-banner";
import { LibSignalUpgradeNotice } from "@/components/privacy/libsignal-upgrade-notice";
import { ChatSearchBar } from "@/components/chat-search-bar";
import { ScreenTopAccent } from "@/components/screen-top-accent";
import { PeerAvatar } from "@/components/peer-avatar";
import { ThemedText } from "@/components/themed-text";
import { IconSymbol } from "@/components/ui/icon-symbol";
import { ScalePressable } from "@/components/ui/scale-pressable";
import { useConversations } from "@/hooks/use-conversations";
import { useGroupInvites } from "@/hooks/use-group-invites";
import { useGroups } from "@/hooks/use-groups";
import { useMessageRequests } from "@/hooks/use-message-requests";
import { filterConversations } from "@/lib/chat/filter-conversations";
import { fallbackGroupTitle } from "@/lib/session/group-state-payload";
import { formatConversationTime } from "@/lib/chat/format-conversation-time";
import { formatMessageRequestPreview } from "@/lib/chat/message-requests";
import { useColors, useThemeStore } from "@/stores/theme-store";
import { getChatRowItemType } from "@/lib/ui/list-item-types";
import { useChatsListTopPin } from "@/hooks/use-chats-list-top-pin";

import { t } from "@/lib/i18n";
const ROW_HEIGHT = 56;
const AVATAR = 46;

function chatRowAvatarInitials(label: string): string {
  return label[0]?.toUpperCase() ?? "?";
}

export default function ChatsScreen() {
  const { lighterInterface } = useLighterMode();
  const colors = useColors();
  const mode = useThemeStore((state) => state.mode);
  const isDark = mode === "dark";
  const avatarFallbackAppearance = useMemo(
    () => ({
      style: [
        styles.avatar,
        {
          backgroundColor: isDark
            ? colors.surfaceElevated
            : colors.backgroundSecondary,
          borderWidth: 1,
          borderColor: colors.surfaceBorder,
        },
      ],
      textStyle: [styles.avatarText, { color: colors.primary }],
      textColor: colors.primary,
    }),
    [colors.backgroundSecondary, colors.primary, colors.surfaceBorder, colors.surfaceElevated, isDark],
  );
  const router = useRouter();
  const [searchQuery, setSearchQuery] = useState("");
  const {
    conversations,
    loading,
    loadingMore: chatsLoadingMore,
    hasMore: chatsHasMore,
    loadMore: loadMoreChats,
  } = useConversations();
  const { groupedRequests } = useMessageRequests();
  const { pendingGroups, pendingGroupIds } = useGroupInvites();
  const {
    groups,
    groupTitles,
    loading: groupsLoading,
    loadedOnce: groupsLoadedOnce,
    loadingMore: groupsLoadingMore,
    hasMore: groupsHasMore,
    loadMore: loadMoreGroups,
  } = useGroups();

  const filteredChats = useMemo(
    () => filterConversations(conversations, searchQuery),
    [conversations, searchQuery],
  );

  const mergedRows = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const groupRows = groups
      .filter((g) => {
        if (pendingGroupIds.has(g.id)) return false;
        if (!q) return true;
        const title = groupTitles[g.id] ?? fallbackGroupTitle(g.id);
        return title.toLowerCase().includes(q) || g.id.toLowerCase().includes(q);
      })
      .map((g) => ({
        kind: "group" as const,
        id: g.id,
        title: groupTitles[g.id] ?? fallbackGroupTitle(g.id),
        preview: g.lastMessagePreview ?? "",
        at: Date.parse(g.lastActivityAt || g.createdAt) || 0,
        unreadCount: g.unreadCount ?? 0,
      }));
    const chatRows = filteredChats.map((c) => ({
      kind: "dm" as const,
      id: c.id,
      title: c.peerUsername,
      preview: c.lastMessagePreview,
      at: c.lastMessageAt,
      unreadCount: c.unreadCount,
      peerUsername: c.peerUsername,
      peerUserId: c.peerUserId,
    }));
    const requestRows = groupedRequests
      .filter((r) => {
        if (!q) return true;
        return (
          r.displayName.toLowerCase().includes(q) ||
          t("chats.messageRequest").includes(q)
        );
      })
      .map((r) => ({
        kind: "request" as const,
        id: `request:${r.senderKey}`,
        senderKey: r.senderKey,
        senderUserId: r.senderUserId,
        senderDeviceId: r.senderDeviceId,
        senderUsername: r.senderUsername,
        title: r.displayName,
        preview: formatMessageRequestPreview(r.count),
        at: r.latestAt,
        count: r.count,
      }));
    const groupRequestRows = pendingGroups
      .filter((g) => {
        if (!q) return true;
        const title = g.title ?? groupTitles[g.id] ?? fallbackGroupTitle(g.id);
        return title.toLowerCase().includes(q) || g.id.toLowerCase().includes(q) || t("chats.groupInviteRequestLower").includes(q);
      })
      .map((g) => ({
        kind: "request" as const,
        id: `group-request:${g.id}`,
        groupId: g.id,
        senderKey: `group:${g.id}`,
        senderUserId: g.invitedByUserId ?? "",
        senderDeviceId: "",
        senderUsername: "",
        title: g.title ?? groupTitles[g.id] ?? fallbackGroupTitle(g.id),
        preview: t("chats.groupInviteRequest"),
        at: g.lastMessageAt || g.createdAt,
        count: 1,
        isGroupInvite: true as const,
      }));
    return [...groupRows, ...chatRows, ...requestRows, ...groupRequestRows].sort((a, b) => b.at - a.at);
  }, [filteredChats, groups, groupTitles, groupedRequests, pendingGroupIds, pendingGroups, searchQuery]);
  const {
    attachList,
    onScroll: onListScroll,
    onScrollBeginDrag: onListScrollBeginDrag,
    onScrollEndDrag: onListScrollEndDrag,
    onMomentumScrollEnd: onListMomentumScrollEnd,
  } = useChatsListTopPin(mergedRows[0]?.id);

  return (
    <View style={styles.root}>
      <ScreenTopAccent />
      <SafeAreaView testID="chats-screen" style={styles.safe} edges={["top"]}>
        <View style={styles.header}>
          <View style={styles.headerCopy}>
            <ThemedText
              type="title"
              style={[styles.title, { color: colors.text }]}
              lightColor={colors.text}
              darkColor={colors.text}
            >
              {t("chats.title")}
            </ThemedText>
            <ThemedText
              style={[styles.sub, { color: colors.textMuted }]}
              lightColor={colors.textMuted}
              darkColor={colors.textMuted}
            >
              {t("chats.subtitle")}
            </ThemedText>
          </View>
          <ScalePressable
            accessibilityRole="button"
            accessibilityLabel={t("chats.addContactA11y")}
            style={[
              styles.iconButton,
              {
                backgroundColor: colors.surfaceElevated,
                borderColor: colors.surfaceBorder,
              },
            ]}
            testID="chats-add-contact-button"
            onPress={() => router.push("/add-contact")}
          >
            <IconSymbol
              name="person.badge.plus"
              size={22}
              color={colors.text}
            />
          </ScalePressable>
          <ScalePressable
            accessibilityRole="button"
            accessibilityLabel={t("chats.createGroupA11y")}
            testID="create-group-button"
            style={[
              styles.iconButton,
              {
                backgroundColor: colors.surfaceElevated,
                borderColor: colors.surfaceBorder,
              },
            ]}
            onPress={() => router.push("/CreateGroup")}
          >
            <IconSymbol
              name="person.3.fill"
              size={22}
              color={colors.text}
            />
          </ScalePressable>
        </View>

        <ChatSearchBar
          value={searchQuery}
          onChangeText={setSearchQuery}
          visible
          isDark={isDark}
          accentHex={colors.tint}
          glowHex={colors.accentGlow}
        />

        <DevicePendingBanner />
        <RemovalCosignBanner />
        <LibSignalUpgradeNotice />

        {(loading && conversations.length === 0 && mergedRows.length === 0) ||
        (groupsLoading && !groupsLoadedOnce) ? (
          <View style={styles.loadingWrap} testID="chats-loading">
            <ActivityIndicator color={colors.tint} />
          </View>
        ) : (
          <FlashList
            ref={attachList as never}
            onScroll={onListScroll}
            onScrollBeginDrag={onListScrollBeginDrag}
            onScrollEndDrag={onListScrollEndDrag}
            onMomentumScrollEnd={onListMomentumScrollEnd}
            scrollEventThrottle={16}
            style={styles.list}
            data={mergedRows}
            keyExtractor={(item) => item.id}
            getItemType={getChatRowItemType}
            drawDistance={listDrawDistance(lighterInterface)}
            keyboardShouldPersistTaps="handled"
            alwaysBounceVertical={false}
            overScrollMode="never"
            onEndReached={() => {
              if (chatsHasMore && !chatsLoadingMore) void loadMoreChats();
              if (groupsHasMore && !groupsLoadingMore) void loadMoreGroups();
            }}
            onEndReachedThreshold={0.4}
            ListFooterComponent={
              chatsLoadingMore || groupsLoadingMore ? (
                <View style={styles.loadingWrap}>
                  <ActivityIndicator color={colors.tint} />
                </View>
              ) : undefined
            }
            renderItem={({ item, index }) => (
              <ScalePressable
                testID={`chat-row-${index}`}
                style={[
                  styles.chatRow,
                  {
                    backgroundColor: colors.surfaceElevated,
                    borderColor: colors.surfaceBorder,
                  },
                ]}
                contentStyle={styles.chatRowContent}
                onPress={() =>
                  item.kind === "group"
                    ? router.push({
                        pathname: "/GroupRoom" as never,
                        params: { id: item.id, name: item.title },
                      })
                    : item.kind === "request" && "isGroupInvite" in item && item.isGroupInvite
                      ? router.push({
                          pathname: "/GroupRoom" as never,
                          params: { id: item.id.replace(/^group-request:/, ""), name: item.title },
                        })
                    : item.kind === "request"
                      ? router.push({
                          pathname: "/ChatRoom",
                          params: {
                            id: "",
                            name: item.title,
                            requestSenderKey: item.senderKey,
                            requestUsername: item.senderUsername ?? item.title,
                            requestUserId: item.senderUserId ?? "",
                            requestDeviceId: item.senderDeviceId,
                          },
                        })
                      : router.push({
                          pathname: "/ChatRoom",
                          params: {
                            id: item.id,
                            name: item.title,
                          },
                        })
                }
              >
                {item.kind === "dm" ? (
                  <PeerAvatar
                    testID={`chat-row-${index}-avatar`}
                    userId={item.peerUserId}
                    fallbackLabel={item.title}
                    size={AVATAR}
                    fallbackAppearance={avatarFallbackAppearance}
                    getInitials={chatRowAvatarInitials}
                  />
                ) : (
                  <View
                    testID={`chat-row-${index}-avatar`}
                    style={avatarFallbackAppearance.style}
                  >
                    <ThemedText
                      style={avatarFallbackAppearance.textStyle}
                      lightColor={avatarFallbackAppearance.textColor}
                      darkColor={avatarFallbackAppearance.textColor}
                    >
                      {chatRowAvatarInitials(item.title)}
                    </ThemedText>
                  </View>
                )}

                <View style={styles.chatBody}>
                  <View style={styles.topLine}>
                    <View style={styles.nameRow}>
                      <ThemedText
                        type="defaultSemiBold"
                        numberOfLines={1}
                        testID={`chat-row-${index}-name`}
                        style={[styles.name, { color: colors.text }]}
                        lightColor={colors.text}
                        darkColor={colors.text}
                      >
                        {item.title}
                      </ThemedText>
                      {item.kind === "request" ? (
                        <View
                          testID={`request-badge-${item.senderKey}`}
                          style={[
                            styles.requestBadge,
                            {
                              backgroundColor: colors.warningSurface,
                              borderColor: colors.warningBorder,
                            },
                          ]}
                        >
                          <ThemedText
                            style={[styles.requestBadgeText, { color: colors.warning }]}
                            lightColor={colors.warning}
                            darkColor={colors.warning}
                          >
                            {t("chats.request")}
                          </ThemedText>
                        </View>
                      ) : null}
                    </View>
                    <ThemedText
                      style={[styles.timeText, { color: colors.textMuted }]}
                      lightColor={colors.textMuted}
                      darkColor={colors.textMuted}
                    >
                      {formatConversationTime(item.at)}
                    </ThemedText>
                  </View>
                  <View style={styles.bottomLine}>
                    <ThemedText
                      numberOfLines={1}
                      testID={`chat-row-${index}-preview`}
                      style={[
                        styles.lastMessage,
                        { color: colors.textSecondary },
                      ]}
                      lightColor={colors.textSecondary}
                      darkColor={colors.textSecondary}
                    >
                      {item.preview || t("chats.noMessagesYet")}
                    </ThemedText>
                    {(item.kind === "dm" || item.kind === "group") && (item as { unreadCount?: number }).unreadCount ? (
                      <View
                        style={[
                          styles.unreadBadge,
                          { backgroundColor: colors.primary },
                        ]}
                      >
                        <ThemedText
                          style={[
                            styles.unreadText,
                            { color: colors.onPrimary },
                          ]}
                          lightColor={colors.onPrimary}
                          darkColor={colors.onPrimary}
                        >
                          {(item as { unreadCount?: number }).unreadCount}
                        </ThemedText>
                      </View>
                    ) : null}
                  </View>
                </View>
              </ScalePressable>
            )}
            ItemSeparatorComponent={() => (
              <View style={styles.separatorGhost} />
            )}
            ListEmptyComponent={
              <View style={styles.empty}>
                <ThemedText
                  type="defaultSemiBold"
                  style={{ color: colors.text }}
                  lightColor={colors.text}
                  darkColor={colors.text}
                >
                  {searchQuery.trim() ? t("chats.noMatching") : t("chats.noChats")}
                </ThemedText>
                <ThemedText
                  style={[styles.emptyHint, { color: colors.textMuted }]}
                  lightColor={colors.textMuted}
                  darkColor={colors.textMuted}
                >
                  {searchQuery.trim()
                    ? t("chats.tryDifferentSearch")
                    : t("chats.tapPlus")}
                </ThemedText>
                {!searchQuery.trim() ? (
                  <ScalePressable
                    style={[
                      styles.emptyCta,
                      { backgroundColor: colors.tint },
                    ]}
                    onPress={() => router.push("/add-contact")}
                  >
                    <ThemedText
                      style={{ color: colors.onPrimary, fontWeight: "700" }}
                      lightColor={colors.onPrimary}
                      darkColor={colors.onPrimary}
                    >
                      {t("chats.addContactA11y")}
                    </ThemedText>
                  </ScalePressable>
                ) : null}
              </View>
            }
          />
        )}
      </SafeAreaView>
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  safe: {
    flex: 1,
    backgroundColor: "transparent",
  },
  header: {
    paddingHorizontal: 18,
    paddingTop: 8,
    paddingBottom: 30,
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "flex-start",
    gap: 12,
  },
  headerCopy: {
    flex: 1,
    minWidth: 0,
  },
  title: {
    fontSize: 32,
    fontWeight: "800",
    letterSpacing: -0.8,
  },
  sub: {
    marginTop: 4,
    fontSize: 13,
    lineHeight: 18,
  },
  iconButton: {
    padding: 10,
    borderRadius: 16,
    borderWidth: 1,
    marginTop: 4,
  },
  loadingWrap: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    paddingTop: 40,
  },
  list: {
    flex: 1,
    paddingTop: 4,
  },
  chatRow: {
    minHeight: ROW_HEIGHT,
    paddingHorizontal: 14,
    paddingVertical: 10,
    marginHorizontal: 10,
    marginVertical: 4,
    borderRadius: 18,
    borderWidth: 1,
  },
  chatRowContent: {
    width: "100%",
    flexDirection: "column",
    alignItems: "flex-start",
    gap: 8,
  },
  avatar: {
    width: AVATAR,
    height: AVATAR,
    borderRadius: AVATAR / 2,
    justifyContent: "center",
    alignItems: "center",
  },
  avatarText: {
    fontSize: 17,
    lineHeight: 22,
    fontWeight: "800",
    includeFontPadding: false,
  },
  chatBody: {
    width: "100%",
    gap: 4,
  },
  topLine: {
    width: "100%",
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  bottomLine: {
    width: "100%",
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  nameRow: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    minWidth: 0,
  },
  name: {
    flexShrink: 1,
    fontSize: 16,
    textAlign: "left",
  },
  requestBadge: {
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 999,
    borderWidth: 1,
  },
  requestBadgeText: {
    fontSize: 11,
    fontWeight: "700",
  },
  timeText: {
    fontSize: 11,
  },
  lastMessage: {
    flex: 1,
    fontSize: 13,
    textAlign: "left",
  },
  unreadBadge: {
    borderRadius: 10,
    minWidth: 22,
    height: 22,
    justifyContent: "center",
    alignItems: "center",
    paddingHorizontal: 6,
  },
  unreadText: {
    fontSize: 11,
    fontWeight: "800",
  },
  separatorGhost: {
    height: 0,
  },
  empty: {
    paddingTop: 48,
    paddingHorizontal: 24,
    alignItems: "center",
    gap: 8,
  },
  emptyHint: {
    fontSize: 14,
    lineHeight: 20,
    textAlign: "left",
  },
  emptyCta: {
    marginTop: 12,
    paddingHorizontal: 20,
    paddingVertical: 12,
    borderRadius: 14,
  },
});
