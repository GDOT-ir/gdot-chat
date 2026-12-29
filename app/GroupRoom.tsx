import { FlashList } from "@shopify/flash-list";
import { useLocalSearchParams, useRouter } from "expo-router";
import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { ActivityIndicator, StyleSheet } from "react-native";

import { DisappearingTimerBar } from "@/components/chat/disappearing-timer";
import { FederatedDomainBadge } from "@/components/federation/federated-domain-badge";
import { GroupInviteBanner } from "@/components/chat/group-invite-banner";
import {
  GroupMessageRow,
  type GroupReceiptLabel,
} from "@/components/chat/group-message-row";
import {
  RoomComposer,
  RoomVideoOverlay,
  type RoomComposerHandle,
  type RoomComposerTestIDs,
  type RoomVideoOverlayHandle,
} from "@/components/chat/room-composer";
import { RoomHeaderOptions } from "@/components/chat/room-header";
import { RoomLayout } from "@/components/chat/room-layout";
import {
  ROOM_MESSAGE_LIST_PROPS,
  RoomMessageListArea,
} from "@/components/chat/room-message-list";
import {
  RoomReactionOverlay,
  type ReactionAnchor,
  type RoomReactionOverlayHandle,
} from "@/components/chat/room-reaction-overlay";
import {
  IdentityAlertBanner,
  identityBannerText,
} from "@/components/identity/identity-alert-banner";
import { useComposerBlock } from "@/components/identity/send-blocked-banner";
import { ThemedText } from "@/components/themed-text";
import { ScalePressable } from "@/components/ui/scale-pressable";
import { useComposerDraft } from "@/hooks/use-composer-draft";
import { useUnseenIdentityAlerts } from "@/hooks/use-contact-trust";
import { useConversationMessages } from "@/hooks/use-conversation-messages";
import { useReactions } from "@/hooks/use-reactions";
import { useSwipeBackGesture } from "@/hooks/use-swipe-back";
import { localMessageToUi } from "@/lib/chat/local-message-ui";
import { createContextualStableMapper } from "@/lib/chat/stable-map";
import type { Message } from "@/lib/chat/types";
import type { LocalMessage } from "@/lib/db/types";
import { useGroupFederation } from "@/hooks/use-group-federation";
import { useGroupInvites } from "@/hooks/use-group-invites";
import { onGroupInvitesChanged } from "@/lib/chat/group-invite-bus";
import { onGroupStateChanged } from "@/lib/chat/group-state-bus";
import { resolveGroupMemberDisplay } from "@/lib/session/group-member-display";
import { useAppServices } from "@/lib/services/app-services-context";
import { getMessageItemType } from "@/lib/ui/list-item-types";
import { useSettingsStore } from "@/stores/settings-store";
import { useColors } from "@/stores/theme-store";

const NO_REACTIONS: never[] = [];
const keyExtractor = (item: Message) => item.id;
const GROUP_COMPOSER_TEST_IDS: RoomComposerTestIDs = {
  input: "group-composer-input",
  attach: "group-composer-attach",
  attachPrefix: "group-attach",
  recordHint: "group-record-hint",
  sendButton: "group-composer-send-button",
  sendWrapper: "group-composer-send",
  actionsWrapper: "group-composer-actions",
  voiceControlsWrapper: "group-voice-controls",
};

type GroupUiMapContext = {
  reactionsByMessageId: Record<string, Message["reactions"]>;
  attachments: Record<string, Parameters<typeof localMessageToUi>[3]>;
};

export default function GroupRoomScreen() {
  const { id, name } = useLocalSearchParams<{ id: string; name?: string }>();
  const groupId = id || "";
  const [localTitle, setLocalTitle] = useState<string | null>(null);
  const title = localTitle || name || "Group";

  const {
    syncService,
    groupStore,
    conversationStore,
    mediaTransfer,
    contactTrust,
    hardwareKeys,
    groupSenderKeyService,
    messageNotificationCoordinator,
    federatedTrustStore,
  } = useAppServices();
  const groupFederation = useGroupFederation(groupId, groupStore, federatedTrustStore);
  const strictGroups = useSettingsStore(
    (s) => s.toggles["group-unverified-block"] === true,
  );
  const [unverifiedBlock, setUnverifiedBlock] = useState<string | null>(null);
  const [needsConfirm, setNeedsConfirm] = useState(false);
  const [inviteState, setInviteState] = useState<"accepted" | "pending">("accepted");
  const [invitedByUserId, setInvitedByUserId] = useState<string | null>(null);
  const [inviteBusy, setInviteBusy] = useState(false);
  const [inviteError, setInviteError] = useState<string | null>(null);
  const { acceptGroup, leaveGroup, leaveAndBlockGroup } = useGroupInvites();
  const [resolvedInviteGroupId, setResolvedInviteGroupId] = useState<string | null>(null);
  const inviteResolved = !groupId || resolvedInviteGroupId === groupId;
  const isInvitePending = inviteState === "pending";
  // Phase 2 round 0: this phone may not send (app gate, software-key fallback) → send + record are
  // greyed out and disabled. A member whose identity changed does not block the group (the
  // sender-key fan-out skips them), so no peer block here.
  const composerBlocked = useComposerBlock(hardwareKeys);
  const sendBlockMessage = unverifiedBlock ?? composerBlocked?.message ?? null;

  const router = useRouter();
  const colors = useColors();

  const [recordingLive, setRecordingLive] = useState(false);
  const [highlightState, setHighlightState] = useState<{
    messageId: string;
    emoji: string;
  } | null>(null);
  const [receiptLabels, setReceiptLabels] = useState<
    Record<string, GroupReceiptLabel>
  >({});
  const [resolvedReceipts, setResolvedReceipts] = useState<{
    groupId: string;
    ids: Set<string>;
  }>(() => ({ groupId: "", ids: new Set() }));
  const [expandedReceiptId, setExpandedReceiptId] = useState<string | null>(
    null,
  );
  const [activePlaybackId, setActivePlayback] = useState<string | null>(null);

  const composerRef = useRef<RoomComposerHandle>(null);
  const videoOverlayRef = useRef<RoomVideoOverlayHandle>(null);
  const reactionOverlayRef = useRef<RoomReactionOverlayHandle>(null);
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const { draft, getDraft, setDraft, clearDraft } = useComposerDraft(groupId);
  const {
    messages: localMessages,
    loading: messagesLoading,
    attachments,
    reload: reloadMessages,
    loadOlder,
    loadingOlder,
    hasMore,
  } = useConversationMessages(groupId || undefined);

  const { reactionsByMessageId, sendReaction, currentUserId } = useReactions({
    conversationId: groupId || undefined,
    groupId: groupId || undefined,
  });

  useEffect(() => {
    if (!groupId) return;
    let alive = true;
    const loadInvite = async () => {
      const g = await groupStore.getGroup(groupId).catch(() => null);
      if (!alive) return;
      setInviteState(g?.inviteState === "pending" ? "pending" : "accepted");
      setInvitedByUserId(g?.invitedByUserId ?? null);
      setLocalTitle(g?.title ?? null);
      setResolvedInviteGroupId(groupId);
    };
    void loadInvite();
    return () => {
      alive = false;
    };
  }, [groupId, groupStore]);
  useEffect(() => {
    if (!groupId) return;
    const syncLocal = () => void groupStore.getGroup(groupId).then((g) => {
      setInviteState(g?.inviteState === "pending" ? "pending" : "accepted");
      setInvitedByUserId(g?.invitedByUserId ?? null);
      setLocalTitle(g?.title ?? null);
    }).catch(() => undefined);
    const u1 = onGroupInvitesChanged(syncLocal);
    const u2 = onGroupStateChanged((gid) => { if (gid === groupId) syncLocal(); });
    return () => { u1(); u2(); };
  }, [groupId, groupStore]);

  // FEAT-26 follow-up + FEAT-29: suppress alerts for open accepted group (paused while pending).
  useEffect(() => {
    if (!inviteResolved || isInvitePending || !groupId || !messageNotificationCoordinator) return;
    return messageNotificationCoordinator.setActiveConversation({
      kind: "group",
      id: groupId,
    });
  }, [groupId, inviteResolved, isInvitePending, messageNotificationCoordinator]);

  // Step 9: members' identity alerts (device changes, changed identity -> not sent group messages).
  const [memberList, setMemberList] = useState<{ userId: string; username: string }[]>([]);
  const [membersSettledFor, setMembersSettledFor] = useState<string | null>(null);
  const [confirmSettledFor, setConfirmSettledFor] = useState<string | null>(null);
  useEffect(() => {
    if (!groupId) return;
    let cancelled = false;
    void (async () => {
      const list = ((await groupStore.listMembers(groupId, true).catch(() => [])) ?? []).filter(
        (m) => m.userId !== currentUserId,
      );
      const convs = await conversationStore?.listAll?.().catch(() => []) ?? [];
      const byPeer = new Map(convs.map((c) => [c.peerUserId, c.peerUsername]));
      if (!cancelled) {
        setMembersSettledFor(groupId);
        setMemberList(list.map((m) => ({ userId: m.userId, username: resolveGroupMemberDisplay({ userId: m.userId, memberUsername: m.username, usernameSource: m.usernameSource, serverDomain: m.serverDomain, local1to1Username: byPeer.get(m.userId) }).label })));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [groupId, groupStore, conversationStore, currentUserId]);

  const memberIds = useMemo(() => memberList.map((m) => m.userId), [memberList]);
  const memberAlerts = useUnseenIdentityAlerts(memberIds);
  const memberBanner = useMemo(() => {
    const withAlerts = memberList.filter((m) => memberAlerts[m.userId]?.length);
    if (withAlerts.length === 0) return null;
    // Changed identities first: they are the ones not getting messages.
    withAlerts.sort(
      (a, b) =>
        Number(memberAlerts[b.userId]!.some((x) => x.kind === "contact_mik_changed")) -
        Number(memberAlerts[a.userId]!.some((x) => x.kind === "contact_mik_changed")),
    );
    const first = withAlerts[0]!;
    const alerts = memberAlerts[first.userId]!;
    const text = identityBannerText(
      first.username || "A member",
      alerts,
      alerts.some((x) => x.kind === "contact_mik_changed"),
      "group",
    );
    if (!text) return null;
    const more = withAlerts.length - 1;
    return {
      userId: first.userId,
      others: withAlerts.map((m) => m.userId),
      text:
        more > 0
          ? { ...text, body: text.body + " (" + more + " more " + (more === 1 ? "member" : "members") + " also changed.)" }
          : text,
    };
  }, [memberAlerts, memberList]);

  useEffect(() => {
    if (!groupId) return;
    let cancelled = false;
    void (async () => {
      const group = await groupStore.getGroup(groupId).catch(() => null);
      const mine =
        (await groupStore.listMembers(groupId, true).catch(() => [])) ?? [];
      if (cancelled) return;
      setConfirmSettledFor(groupId);
      setNeedsConfirm(
        !!group &&
          group.membershipConfirmed === false &&
          group.myRole === "admin" &&
          mine.length > 0,
      );
      if (!strictGroups) {
        setUnverifiedBlock(null);
        return;
      }
      for (const m of mine) {
        if (m.userId === currentUserId || m.reviewState !== "pending") continue;
        const status = await contactTrust.status(m.userId).catch(() => null);
        if (!status?.verified) {
          if (!cancelled) {
            setUnverifiedBlock(
              `Review ${m.username || "the new member"} before sending. Their safety number is not verified.`,
            );
          }
          return;
        }
      }
      if (!cancelled) setUnverifiedBlock(null);
    })();
    return () => {
      cancelled = true;
    };
  }, [contactTrust, currentUserId, groupId, groupStore, memberList, strictGroups]);

  useEffect(() => {
    if (
      !groupId ||
      typeof groupSenderKeyService.insertSystemNotice !== "function"
    ) {
      return;
    }
    for (const m of memberList) {
      const alerts = memberAlerts[m.userId] ?? [];
      const changed = alerts.find(
        (a) =>
          a.kind === "contact_mik_changed" ||
          a.kind === "contact_identity_key_changed",
      );
      if (!changed) continue;
      void groupSenderKeyService.insertSystemNotice(
        groupId,
        `${m.username || "A member"}'s safety number changed.`,
        `keychg:${groupId}:${m.userId}:${changed.key}`,
      );
    }
  }, [groupId, groupSenderKeyService, memberAlerts, memberList]);

  useEffect(() => {
    return () => {
      if (highlightTimerRef.current) {
        clearTimeout(highlightTimerRef.current);
        highlightTimerRef.current = null;
      }
    };
  }, []);

  const swipeBackGesture = useSwipeBackGesture(!recordingLive);

  // React Compiler-clean row identity cache: unchanged rows keep exact object identity for FlashList/GroupMessageRow.
  const [mapMessages] = useState(() =>
    createContextualStableMapper<LocalMessage, GroupUiMapContext, Message>(
      (m) => m.id,
      (m, c) =>
        [
          m,
          c.reactionsByMessageId[m.id] ?? NO_REACTIONS,
          m.attachmentId ? c.attachments[m.attachmentId] : undefined,
        ] as const,
      (m, c) =>
        localMessageToUi(
          m,
          m.direction === "outgoing"
            ? "You"
            : m.senderDeviceId === "system"
              ? "System"
              : (m.senderUserId ?? m.senderDeviceId).slice(0, 8),
          c.reactionsByMessageId[m.id] ?? NO_REACTIONS,
          m.attachmentId ? c.attachments[m.attachmentId] : undefined,
        ),
    ),
  );
  const messages = useMemo(
    () => mapMessages(localMessages, { reactionsByMessageId, attachments }),
    [attachments, localMessages, mapMessages, reactionsByMessageId],
  );

  const messagesRef = useRef(messages);
  useLayoutEffect(() => {
    messagesRef.current = messages;
  }, [messages]);

  // Each incoming message is marked read (and its read receipt sent) once per screen visit — not
  // again on every list refresh, which used to re-send receipts for the whole page each time.
  const markedReadRef = useRef<{ groupId: string; ids: Set<string> }>({
    groupId,
    ids: new Set(),
  });
  useLayoutEffect(() => {
    if (markedReadRef.current.groupId !== groupId) {
      markedReadRef.current = { groupId, ids: new Set() };
    }
  }, [groupId]);

  // Group receipt aggregates for outgoing text
  useEffect(() => {
    if (!groupId) return;
    let cancelled = false;
    const markReceiptsResolved = () => {
      setResolvedReceipts((prev) => {
        const ids = prev.groupId === groupId ? prev.ids : new Set<string>();
        if (
          prev.groupId === groupId &&
          localMessages.every((m) => ids.has(m.id))
        ) {
          return prev;
        }
        return {
          groupId,
          ids: new Set([...ids, ...localMessages.map((m) => m.id)]),
        };
      });
    };
    void (async () => {
      const next: Record<string, GroupReceiptLabel> = {};
      const members = (
        (await groupStore.listMembers(groupId, true).catch((error: unknown) => {
          if (!cancelled) markReceiptsResolved();
          throw error;
        })) ?? []
      ).filter((m) => m.userId !== currentUserId);
      for (const m of localMessages) {
        if (m.direction !== "outgoing" || m.kind !== "text") continue;
        let agg: Awaited<ReturnType<typeof syncService.getGroupReceiptAggregate>>;
        try {
          agg = await syncService.getGroupReceiptAggregate(
            groupId,
            m.clientId,
          );
        } catch (error) {
          if (!cancelled) markReceiptsResolved();
          throw error;
        }
        if (!agg) continue;
        const deliveredAll =
          members.length > 0 &&
          members.every((mem) => agg.deliveredUserIds.includes(mem.userId));
        const label = deliveredAll
          ? `Delivered to all · Read by ${agg.readUserIds.length}`
          : `Delivered ${agg.deliveredUserIds.length}/${members.length} · Read ${agg.readUserIds.length}`;
        const nameFor = (uid: string) => {
          const mem = members.find((x) => x.userId === uid);
          return resolveGroupMemberDisplay({ userId: uid, memberUsername: mem?.username, usernameSource: mem?.usernameSource, serverDomain: mem?.serverDomain, local1to1Username: memberList.find((x) => x.userId === uid)?.username }).label;
        };
        next[m.id] = {
          label,
          info: [
            agg.deliveredUserIds.length
              ? `Delivered: ${agg.deliveredUserIds.map(nameFor).join(", ")}`
              : "Delivered: —",
            agg.readUserIds.length
              ? `Read: ${agg.readUserIds.map(nameFor).join(", ")}`
              : "Read: —",
          ].join("\n"),
        };
      }
      if (!cancelled) {
        setReceiptLabels((prev) =>
          JSON.stringify(prev) === JSON.stringify(next) ? prev : next,
        );
        markReceiptsResolved();
      }

      const marked = markedReadRef.current.ids;
      const unread = localMessages
        .filter(
          (m) =>
            m.direction === "incoming" &&
            m.kind !== "system" &&
            m.senderDeviceId !== "system" &&
            m.senderUserId &&
            !marked.has(m.clientId),
        )
        .map((m) => ({
          clientMessageId: m.clientId,
          senderUserId: m.senderUserId!,
          senderDeviceId: m.senderDeviceId,
        }));
      const currentGroup = await groupStore.getGroup(groupId).catch(() => null);
      if (!isInvitePending && currentGroup?.inviteState !== "pending" && unread.length && !cancelled) {
        for (const u of unread) marked.add(u.clientMessageId);
        void Promise.resolve(
          syncService.markGroupMessagesRead(groupId, unread),
        ).catch(() => {
          // Not sent (offline / locked): allow another try on a later refresh.
          for (const u of unread) marked.delete(u.clientMessageId);
        });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [groupId, isInvitePending, localMessages, groupStore, syncService, currentUserId, memberList]);

  const handleOpenGroupInfo = useCallback(() => {
    router.push({
      pathname: "/GroupInfo" as never,
      params: { id: groupId, name: title },
    });
  }, [groupId, router, title]);

  const handleOpenConfirmMembers = useCallback(() => {
    router.push({
      pathname: "/group-membership-confirm",
      params: { id: groupId },
    });
  }, [groupId, router]);

  const handleReviewMemberBanner = useCallback(() => {
    if (!memberBanner) return;
    router.push({
      pathname: "/safety-number",
      params: { peerUserId: memberBanner.userId },
    });
  }, [memberBanner, router]);

  const handleDismissMemberBanner = useCallback(() => {
    if (!memberBanner) return;
    void (async () => {
      for (const uid of memberBanner.others) {
        await contactTrust.acknowledge(uid).catch(() => undefined);
      }
    })();
  }, [contactTrust, memberBanner]);

  const handleMessageLongPress = useCallback(
    (messageId: string, layout: ReactionAnchor) => {
      reactionOverlayRef.current?.open(messageId, layout);
    },
    [],
  );

  const dispatchReaction = useCallback(
    (messageId: string, emoji: string): boolean => {
      if (sendBlockMessage) {
        composerRef.current?.setError(sendBlockMessage);
        return false;
      }
      const msg = messagesRef.current.find((m) => m.id === messageId);
      void sendReaction(
        messageId,
        emoji,
        "group",
        msg?.serverEnvelopeId,
        msg?.clientId,
      );
      return true;
    },
    [sendBlockMessage, sendReaction],
  );

  const handleReactionPress = useCallback(
    (messageId: string, emoji: string) => {
      if (!dispatchReaction(messageId, emoji)) return;
      setHighlightState({ messageId, emoji });
      if (highlightTimerRef.current) {
        clearTimeout(highlightTimerRef.current);
      }
      highlightTimerRef.current = setTimeout(() => {
        highlightTimerRef.current = null;
        setHighlightState(null);
      }, 500);
    },
    [dispatchReaction],
  );

  const onToggleReceipt = useCallback((messageId: string) => {
    setExpandedReceiptId((cur) => (cur === messageId ? null : messageId));
  }, []);
  const onActivatePlayback = useCallback(
    (mid: string) => setActivePlayback(mid),
    [],
  );
  const onDeactivatePlayback = useCallback(() => {
    setActivePlayback(null);
  }, []);
  const onDownloadMedia = useCallback(
    (attachmentId: string) => {
      void mediaTransfer
        .downloadAttachment(attachmentId)
        .then(() => reloadMessages())
        .catch((e: unknown) => {
          composerRef.current?.setError(
            e instanceof Error ? e.message : "Download failed.",
          );
        });
    },
    [mediaTransfer, reloadMessages],
  );
  const onMediaError = useCallback((m: string) => {
    composerRef.current?.setError(m);
  }, []);
  const onEndReachedOlder = useCallback(() => {
    if (!hasMore || loadingOlder) return;
    void loadOlder();
  }, [hasMore, loadingOlder, loadOlder]);

  const renderItem = useCallback(
    ({ item }: { item: Message }) => (
      <GroupMessageRow
        item={item}
        currentUserId={currentUserId}
        isActive={activePlaybackId === item.id}
        highlightEmoji={
          highlightState?.messageId === item.id ? highlightState.emoji : null
        }
        receipt={receiptLabels[item.id]}
        isReceiptExpanded={expandedReceiptId === item.id}
        onToggleReceipt={onToggleReceipt}
        onLongPress={handleMessageLongPress}
        onReactionPress={handleReactionPress}
        onActivatePlayback={onActivatePlayback}
        onDeactivatePlayback={onDeactivatePlayback}
        onDownloadMedia={onDownloadMedia}
        onMediaError={onMediaError}
      />
    ),
    [
      activePlaybackId,
      currentUserId,
      expandedReceiptId,
      handleMessageLongPress,
      handleReactionPress,
      highlightState,
      onActivatePlayback,
      onDeactivatePlayback,
      onDownloadMedia,
      onMediaError,
      onToggleReceipt,
      receiptLabels,
    ],
  );

  const listEmptyComponent = useMemo(
    () =>
      messagesLoading ? null : (
        <ThemedText style={styles.emptyText}>No messages yet</ThemedText>
      ),
    [messagesLoading],
  );

  const listHeaderComponent = useMemo(
    () =>
      loadingOlder ? (
        <ActivityIndicator style={styles.loadingOlderIndicator} />
      ) : null,
    [loadingOlder],
  );

  const visibleMessages = useMemo(
    () =>
      messages.filter(
        (m, index) => {
          const local = localMessages[index];
          return (
            !groupId ||
            !local ||
            local.direction !== "outgoing" ||
            local.kind !== "text" ||
            (resolvedReceipts.groupId === groupId &&
              resolvedReceipts.ids.has(local.id))
          );
        },
      ),
    [groupId, localMessages, messages, resolvedReceipts],
  );
  const initialLoading =
    Boolean(groupId) &&
    (!inviteResolved ||
      messagesLoading ||
      membersSettledFor !== groupId ||
      confirmSettledFor !== groupId ||
      Boolean(groupFederation.loading) ||
      visibleMessages.length !== messages.length);

  return (
    <RoomLayout
      mode="group"
      gesture={swipeBackGesture}
      conversationId={groupId}
      initialLoading={initialLoading}
      fallbackBottomBar={!inviteResolved || isInvitePending}
    >
              <RoomHeaderOptions
                title={title}
                infoButtonTestID="group-info-button"
                onPressInfo={handleOpenGroupInfo}
              />

              <RoomVideoOverlay ref={videoOverlayRef} />

              {inviteResolved && isInvitePending ? (
                <GroupInviteBanner
                  invitedByUserId={invitedByUserId}
                  busy={inviteBusy}
                  error={inviteError}
                  onAccept={() => {
                    setInviteBusy(true);
                    setInviteError(null);
                    void acceptGroup(groupId)
                      .then(() => setInviteState("accepted"))
                      .catch((e: unknown) => setInviteError(e instanceof Error ? e.message : "Could not accept invite"))
                      .finally(() => setInviteBusy(false));
                  }}
                  onLeave={() => {
                    setInviteBusy(true);
                    setInviteError(null);
                    void leaveGroup(groupId)
                      .then(() => router.replace("/(tabs)/chats"))
                      .catch((e: unknown) => setInviteError(e instanceof Error ? e.message : "Could not leave group"))
                      .finally(() => setInviteBusy(false));
                  }}
                  onLeaveAndBlock={() => {
                    setInviteBusy(true);
                    setInviteError(null);
                    void leaveAndBlockGroup(groupId, invitedByUserId)
                      .then(() => router.replace("/(tabs)/chats"))
                      .catch((e: unknown) => setInviteError(e instanceof Error ? e.message : "Could not leave and block"))
                      .finally(() => setInviteBusy(false));
                  }}
                />
              ) : null}

              {needsConfirm ? (
                <ScalePressable
                  testID="group-confirm-members"
                  onPress={handleOpenConfirmMembers}
                  style={styles.confirmBanner}
                >
                  <ThemedText
                    style={[styles.confirmBannerText, { color: colors.error }]}
                  >
                    Confirm who is in this group. Unverified members are highlighted before you sign.
                  </ThemedText>
                </ScalePressable>
              ) : null}

              {memberBanner ? (
                <IdentityAlertBanner
                  testID="group-identity-alert-banner"
                  text={memberBanner.text}
                  onReview={handleReviewMemberBanner}
                  onDismiss={handleDismissMemberBanner}
                />
              ) : null}

              <FederatedDomainBadge
                serverDomain={groupFederation.homeServerDomain}
                labelPrefix={groupFederation.labelPrefix}
                label={groupFederation.badgeLabel}
                unwitnessedWarning={groupFederation.unwitnessedWarning}
                accessibilityLabel={groupFederation.accessibilityLabel}
                testID="group-federated-badge"
              />
              <DisappearingTimerBar
                conversationId={groupId}
                isGroup={true}
                testIDPrefix="group"
              />

              <RoomMessageListArea hold={!inviteResolved}>
                <FlashList
                  {...ROOM_MESSAGE_LIST_PROPS}
                  testID="group-message-list"
                  data={visibleMessages}
                  keyExtractor={keyExtractor}
                  getItemType={getMessageItemType}
                  drawDistance={280}
                  onStartReached={onEndReachedOlder}
                  onStartReachedThreshold={0.4}
                  ListEmptyComponent={messages.length > 0 ? null : listEmptyComponent}
                  ListHeaderComponent={listHeaderComponent}
                  renderItem={renderItem}
                />
              </RoomMessageListArea>

              <RoomReactionOverlay
                ref={reactionOverlayRef}
                onSelect={dispatchReaction}
                onHighlightChange={setHighlightState}
              />

              {!inviteResolved || isInvitePending ? null : <RoomComposer
                ref={composerRef}
                mode="group"
                conversationId={groupId}
                draft={draft}
                getDraft={getDraft}
                setDraft={setDraft}
                clearDraft={clearDraft}
                sendBlockMessage={sendBlockMessage}
                composerBlocked={composerBlocked}
                onReloadMessages={reloadMessages}
                onRecordingLiveChange={setRecordingLive}
                videoOverlayRef={videoOverlayRef}
                discardVoiceOnBlur
                testIDs={GROUP_COMPOSER_TEST_IDS}
              />}
    </RoomLayout>
  );
}

const styles = StyleSheet.create({
  confirmBanner: { padding: 12 },
  confirmBannerText: { fontWeight: "700" },
  emptyText: { opacity: 0.6, textAlign: "center" },
  loadingOlderIndicator: { marginVertical: 12 },
});
