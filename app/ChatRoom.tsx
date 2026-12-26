import { useFocusEffect } from "@react-navigation/native";
import { FlashList, type FlashListRef } from "@shopify/flash-list";
import { useLocalSearchParams, useRouter } from "expo-router";
import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { ActivityIndicator, StyleSheet, View } from "react-native";
import { GestureDetector } from "react-native-gesture-handler";
import {
  KeyboardAvoidingView,
  useKeyboardState,
} from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { ChatMessageRow } from "@/components/chat/chat-message-row";
import { DisappearingTimerBar } from "@/components/chat/disappearing-timer";
import { MessageRequestView } from "@/components/chat/message-request-view";
import {
  RoomComposer,
  RoomVideoOverlay,
  type RoomComposerHandle,
  type RoomComposerTestIDs,
  type RoomVideoOverlayHandle,
} from "@/components/chat/room-composer";
import { RoomHeaderOptions } from "@/components/chat/room-header";
import {
  RoomReactionOverlay,
  type ReactionAnchor,
  type RoomReactionOverlayHandle,
} from "@/components/chat/room-reaction-overlay";
import { FederatedDomainBadge } from "@/components/federation/federated-domain-badge";
import {
  IdentityAlertBanner,
  identityBannerText,
} from "@/components/identity/identity-alert-banner";
import { useComposerBlock } from "@/components/identity/send-blocked-banner";
import { ScreenTopAccent } from "@/components/screen-top-accent";
import { useComposerDraft } from "@/hooks/use-composer-draft";
import { useContactTrust } from "@/hooks/use-contact-trust";
import { useConversationMessages } from "@/hooks/use-conversation-messages";
import { useKeyboardVerticalOffset } from "@/hooks/use-keyboard-vertical-offset";
import { useMessageRequests } from "@/hooks/use-message-requests";
import { useReactions } from "@/hooks/use-reactions";
import { useSwipeBackGesture } from "@/hooks/use-swipe-back";
import { localMessageToUi } from "@/lib/chat/local-message-ui";
import { createContextualStableMapper } from "@/lib/chat/stable-map";
import type { Message } from "@/lib/chat/types";
import type { LocalMessage } from "@/lib/db/types";
import { useAppServices } from "@/lib/services/app-services-context";
import { getMessageItemType } from "@/lib/ui/list-item-types";
import {
  READ_RECEIPTS_TOGGLE_ID,
  useSettingsStore,
} from "@/stores/settings-store";
import { useColors } from "@/stores/theme-store";

const NO_REACTIONS: never[] = [];
const keyExtractor = (item: Message) => item.id;
const MAINTAIN_VISIBLE_CONFIG = {
  startRenderingFromBottom: true,
  autoscrollToBottomThreshold: 40,
  animateAutoScrollToBottom: true,
} as const;
const CHAT_COMPOSER_TEST_IDS: RoomComposerTestIDs = {
  input: "chat-composer-input",
  attach: "chat-composer-attach",
  attachPrefix: "chat-attach",
  recordHint: "chat-record-hint",
  sendButton: "chat-composer-send",
};

type ChatUiMapContext = {
  contactName: string;
  reactionsByMessageId: Record<string, Message["reactions"]>;
  attachments: Record<string, Parameters<typeof localMessageToUi>[3]>;
};

export default function ChatRoomScreen() {
  const {
    id,
    name,
    requestSenderKey,
    requestUsername,
    requestUserId,
    requestDeviceId,
  } = useLocalSearchParams<{
    id?: string;
    name?: string;
    requestSenderKey?: string;
    requestUsername?: string;
    requestUserId?: string;
    requestDeviceId?: string;
  }>();

  const [acceptedChatId, setAcceptedChatId] = useState<string | null>(null);
  const [acceptedContactName, setAcceptedContactName] = useState<string | null>(
    null,
  );
  const [requestActionBusy, setRequestActionBusy] = useState<
    "accept" | "reject" | "block" | null
  >(null);
  const [requestActionError, setRequestActionError] = useState<string | null>(
    null,
  );
  const { groupedRequests, acceptSender, rejectSender, blockSender } =
    useMessageRequests();

  const activeChatId = acceptedChatId || (id && id !== "" ? id : "");
  const isRequestMode = Boolean(requestSenderKey && !activeChatId);
  const matchingRequest = useMemo(() => {
    if (!requestSenderKey || activeChatId) return null;
    return groupedRequests.find((g) => g.senderKey === requestSenderKey) ?? null;
  }, [groupedRequests, requestSenderKey, activeChatId]);
  const chatId = activeChatId || "default";

  const {
    syncService,
    conversationStore,
    mediaTransfer,
    contactTrust,
    hardwareKeys,
    federatedTrustStore,
    messageNotificationCoordinator,
  } = useAppServices();
  const [activePlaybackId, setActivePlayback] = useState<string | null>(null);
  const [recordingLive, setRecordingLive] = useState(false);
  const [highlightState, setHighlightState] = useState<{
    messageId: string;
    emoji: string;
  } | null>(null);

  const { draft, getDraft, setDraft, clearDraft } = useComposerDraft(chatId);
  const listRef = useRef<FlashListRef<Message>>(null);
  const composerRef = useRef<RoomComposerHandle>(null);
  const videoOverlayRef = useRef<RoomVideoOverlayHandle>(null);
  const reactionOverlayRef = useRef<RoomReactionOverlayHandle>(null);
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const router = useRouter();
  const colors = useColors();
  const readReceiptsEnabled = useSettingsStore(
    (state) => state.toggles[READ_RECEIPTS_TOGGLE_ID] ?? true,
  );
  const markedDirectReadRef = useRef<{ chatId: string; ids: Set<string> }>({
    chatId: "",
    ids: new Set(),
  });
  const insets = useSafeAreaInsets();
  // The keyboard already covers the gesture bar, so drop the bottom inset while it is open.
  const keyboardVisible = useKeyboardState((state) => state.isVisible);
  const {
    ref: keyboardRef,
    onLayout: onKeyboardLayout,
    offset: keyboardVerticalOffset,
  } = useKeyboardVerticalOffset();

  const contactName = useMemo(
    () =>
      acceptedContactName ||
      name ||
      requestUsername ||
      matchingRequest?.displayName ||
      "Chat",
    [acceptedContactName, name, requestUsername, matchingRequest],
  );

  const {
    messages: localMessages,
    attachments,
    reload: reloadMessages,
    loadOlder,
    loadingOlder,
    hasMore,
  } = useConversationMessages(chatId);
  const { reactionsByMessageId, sendReaction, currentUserId } = useReactions({
    conversationId: chatId,
  });

  const [peerDeviceId, setPeerDeviceId] = useState("");
  const [peerUserId, setPeerUserId] = useState("");
  const [peerServerDomain, setPeerServerDomain] = useState<string | null>(null);
  const [peerUnwitnessedKt, setPeerUnwitnessedKt] = useState(false);

  // FEAT-26 follow-up: suppress alerts for this open chat and clear any existing notification.
  useEffect(() => {
    if (isRequestMode || !chatId || !messageNotificationCoordinator) return;
    return messageNotificationCoordinator.setActiveConversation({
      kind: "conversation",
      id: chatId,
    });
  }, [chatId, isRequestMode, messageNotificationCoordinator]);

  // N4-14: send E2EE 1:1 read receipts when viewing unread incoming messages in a normal chat.
  // Never sent in request mode or when the user disabled Read receipts in Settings.
  useEffect(() => {
    if (
      isRequestMode ||
      !readReceiptsEnabled ||
      !chatId ||
      !syncService?.sendDirectReadReceipts
    ) {
      return;
    }
    if (markedDirectReadRef.current.chatId !== chatId) {
      markedDirectReadRef.current = { chatId, ids: new Set() };
    }
    const marked = markedDirectReadRef.current.ids;
    const unreadIds = localMessages
      .filter(
        (m) =>
          m.direction === "incoming" &&
          m.kind !== "system" &&
          m.senderDeviceId !== "system" &&
          !!m.clientId &&
          !marked.has(m.clientId),
      )
      .map((m) => m.clientId);
    if (unreadIds.length === 0) return;
    for (const msgId of unreadIds) marked.add(msgId);
    void Promise.resolve(
      syncService.sendDirectReadReceipts(chatId, unreadIds),
    ).catch(() => {
      for (const msgId of unreadIds) marked.delete(msgId);
    });
  }, [chatId, isRequestMode, localMessages, readReceiptsEnabled, syncService]);

  useEffect(() => {
    if (isRequestMode) return;
    void (async () => {
      const conv = await conversationStore.getById(chatId);
      if (!conv) return;
      setPeerDeviceId(conv.peerDeviceId);
      setPeerUserId(conv.peerUserId);
      const dom = conv.peerServerDomain ?? null;
      setPeerServerDomain(dom);
      if (dom && federatedTrustStore) {
        const pin = await federatedTrustStore.get(dom).catch(() => null);
        setPeerUnwitnessedKt((pin?.ktWitnessQuorum ?? 0) === 0);
      } else {
        setPeerUnwitnessedKt(false);
      }
    })();
  }, [chatId, conversationStore, federatedTrustStore, isRequestMode]);

  useEffect(() => {
    return () => {
      if (highlightTimerRef.current) {
        clearTimeout(highlightTimerRef.current);
        highlightTimerRef.current = null;
      }
    };
  }, []);

  // Step 9: the contact's verified identity (MIK). A changed identity blocks sending; device
  // changes show a banner (alerts are always on).
  const { status: trustStatus, reload: reloadTrust } = useContactTrust(
    peerUserId || null,
  );
  // Phase 2 round 0: one combined block (app gate, software-key fallback, contact identity changed /
  // re-keyed) greys out and disables send + record; the send path still enforces every rule.
  const peerSendBlock = trustStatus?.mikChanged
    ? "mik_changed"
    : (trustStatus?.sendBlocked ?? null);
  const composerBlocked = useComposerBlock(hardwareKeys, peerSendBlock);
  const sendBlockMessage = composerBlocked?.message ?? null;
  const identityBanner = useMemo(
    () =>
      trustStatus
        ? identityBannerText(
            contactName,
            trustStatus.unseenAlerts,
            trustStatus.mikChanged,
            "chat",
          )
        : null,
    [contactName, trustStatus],
  );
  const acknowledgeIdentityAlerts = useCallback(async () => {
    if (!peerUserId) return;
    await contactTrust.acknowledge(peerUserId).catch(() => undefined);
    await reloadTrust();
  }, [contactTrust, peerUserId, reloadTrust]);
  const handleDismissIdentityAlerts = useCallback(() => {
    void acknowledgeIdentityAlerts();
  }, [acknowledgeIdentityAlerts]);

  useFocusEffect(
    useCallback(() => {
      void reloadTrust();
    }, [reloadTrust]),
  );

  const openSafetyNumber = useCallback(() => {
    if (!peerUserId) return;
    router.push({
      pathname: "/safety-number",
      params: { peerUserId, peerDeviceId },
    });
  }, [peerDeviceId, peerUserId, router]);

  // React Compiler-clean row identity cache: unchanged rows keep exact object identity for FlashList/ChatMessageRow.
  const [mapMessages] = useState(() =>
    createContextualStableMapper<LocalMessage, ChatUiMapContext, Message>(
      (m) => m.id,
      (m, c) =>
        [
          m,
          c.contactName,
          c.reactionsByMessageId[m.id] ?? NO_REACTIONS,
          m.attachmentId ? c.attachments[m.attachmentId] : undefined,
        ] as const,
      (m, c) =>
        localMessageToUi(
          m,
          c.contactName,
          c.reactionsByMessageId[m.id] ?? NO_REACTIONS,
          m.attachmentId ? c.attachments[m.attachmentId] : undefined,
        ),
    ),
  );
  const messages = useMemo(
    () =>
      mapMessages(localMessages, {
        contactName,
        reactionsByMessageId,
        attachments,
      }),
    [attachments, contactName, localMessages, mapMessages, reactionsByMessageId],
  );

  const messagesRef = useRef(messages);
  useLayoutEffect(() => {
    messagesRef.current = messages;
  }, [messages]);

  const prevMessageCount = useRef(messages.length);
  useEffect(() => {
    if (messages.length > prevMessageCount.current) {
      requestAnimationFrame(() => {
        listRef.current?.scrollToEnd({ animated: true });
      });
    }
    prevMessageCount.current = messages.length;
  }, [messages.length]);

  const handleMessageLongPress = useCallback(
    (messageId: string, layout: ReactionAnchor) => {
      reactionOverlayRef.current?.open(messageId, layout);
    },
    [],
  );

  const dispatchReaction = useCallback(
    (messageId: string, emoji: string): boolean => {
      if (!peerDeviceId) return false;
      if (sendBlockMessage) {
        composerRef.current?.setError(sendBlockMessage);
        return false;
      }
      const msg = messagesRef.current.find((m) => m.id === messageId);
      void sendReaction(
        messageId,
        emoji,
        peerDeviceId,
        msg?.serverEnvelopeId,
        msg?.clientId,
      );
      return true;
    },
    [peerDeviceId, sendBlockMessage, sendReaction],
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

  const swipeBackGesture = useSwipeBackGesture(!recordingLive);

  const renderItem = useCallback(
    ({ item }: { item: Message }) => (
      <ChatMessageRow
        item={item}
        currentUserId={currentUserId}
        isActive={activePlaybackId === item.id}
        highlightEmoji={
          highlightState?.messageId === item.id ? highlightState.emoji : null
        }
        onLongPress={handleMessageLongPress}
        onReactionPress={handleReactionPress}
        onActivatePlayback={onActivatePlayback}
        onDeactivatePlayback={onDeactivatePlayback}
        onDownloadMedia={onDownloadMedia}
        onMediaError={onMediaError}
        showReadReceipts={readReceiptsEnabled}
      />
    ),
    [
      activePlaybackId,
      currentUserId,
      handleMessageLongPress,
      handleReactionPress,
      highlightState,
      onActivatePlayback,
      onDeactivatePlayback,
      onDownloadMedia,
      onMediaError,
      readReceiptsEnabled,
    ],
  );

  const listHeaderComponent = useMemo(
    () =>
      loadingOlder ? (
        <ActivityIndicator style={styles.loadingOlderIndicator} />
      ) : null,
    [loadingOlder],
  );

  const handleAcceptRequest = useCallback(async () => {
    if (requestActionBusy) return;
    const ids = matchingRequest?.quarantineIds ?? [];
    if (ids.length === 0) return;
    setRequestActionBusy("accept");
    setRequestActionError(null);
    try {
      const conv = await acceptSender(ids);
      if (conv) {
        setAcceptedChatId(conv.id);
        setAcceptedContactName(conv.peerUsername || contactName);
      } else {
        setRequestActionError("Could not open conversation for this request.");
      }
    } catch {
      setRequestActionError("Could not accept message request. Try again.");
    } finally {
      setRequestActionBusy(null);
    }
  }, [acceptSender, contactName, matchingRequest, requestActionBusy]);

  const handleRejectRequest = useCallback(async () => {
    if (requestActionBusy) return;
    const ids = matchingRequest?.quarantineIds ?? [];
    setRequestActionBusy("reject");
    setRequestActionError(null);
    try {
      if (ids.length > 0) {
        await rejectSender(ids);
      }
      router.back();
    } catch {
      setRequestActionError("Could not reject message request. Try again.");
    } finally {
      setRequestActionBusy(null);
    }
  }, [matchingRequest, rejectSender, requestActionBusy, router]);

  const handleBlockRequest = useCallback(async () => {
    if (requestActionBusy) return;
    setRequestActionBusy("block");
    setRequestActionError(null);
    try {
      await blockSender({
        senderUserId:
          matchingRequest?.senderUserId ?? (requestUserId || undefined),
        senderDeviceId:
          matchingRequest?.senderDeviceId ?? (requestDeviceId || ""),
        senderUsername:
          matchingRequest?.senderUsername ??
          (requestUsername || name || undefined),
        quarantineIds: matchingRequest?.quarantineIds ?? [],
      });
      router.back();
    } catch {
      setRequestActionError("Could not block sender. Try again.");
    } finally {
      setRequestActionBusy(null);
    }
  }, [
    blockSender,
    matchingRequest,
    name,
    requestActionBusy,
    requestDeviceId,
    requestUserId,
    requestUsername,
    router,
  ]);

  const onAcceptPress = useCallback(() => {
    void handleAcceptRequest();
  }, [handleAcceptRequest]);
  const onRejectPress = useCallback(() => {
    void handleRejectRequest();
  }, [handleRejectRequest]);
  const onBlockPress = useCallback(() => {
    void handleBlockRequest();
  }, [handleBlockRequest]);

  return (
    <View
      testID="chat-bottom-inset"
      style={[
        styles.safeArea,
        {
          backgroundColor: colors.background,
          paddingBottom: keyboardVisible ? 0 : insets.bottom,
        },
      ]}
    >
      <GestureDetector gesture={swipeBackGesture}>
        <View style={styles.gestureFill} testID="chat-swipe-root">
          <ScreenTopAccent />
          <KeyboardAvoidingView
            // react-native-keyboard-controller@1.22.7 types ref as Ref<typeof View> under RN 0.88.
            ref={keyboardRef as never}
            onLayout={onKeyboardLayout}
            testID="chat-keyboard-avoid"
            style={styles.keyboardRoot}
            behavior="padding"
            // Measured distance from the window top to this view (native header + status bar).
            keyboardVerticalOffset={keyboardVerticalOffset}
          >
            <View style={styles.container}>
              <RoomHeaderOptions title={contactName} />

              <RoomVideoOverlay ref={videoOverlayRef} />

              {identityBanner ? (
                <IdentityAlertBanner
                  text={identityBanner}
                  onReview={openSafetyNumber}
                  onDismiss={handleDismissIdentityAlerts}
                />
              ) : null}

              {isRequestMode ? (
                <MessageRequestView
                  contactName={contactName}
                  pendingCount={matchingRequest ? matchingRequest.count : null}
                  error={requestActionError}
                  busy={requestActionBusy}
                  canAccept={Boolean(matchingRequest)}
                  onAccept={onAcceptPress}
                  onReject={onRejectPress}
                  onBlock={onBlockPress}
                />
              ) : (
                <>
                  <FederatedDomainBadge
                    serverDomain={peerServerDomain}
                    unwitnessedWarning={peerUnwitnessedKt}
                    testID="chat-federated-badge"
                  />
                  <DisappearingTimerBar
                    conversationId={chatId}
                    isGroup={false}
                    testIDPrefix="chat"
                  />

                  <FlashList
                    ref={listRef}
                    testID="chat-message-list"
                    data={messages}
                    keyExtractor={keyExtractor}
                    getItemType={getMessageItemType}
                    contentContainerStyle={styles.messageList}
                    keyboardShouldPersistTaps="handled"
                    maintainVisibleContentPosition={MAINTAIN_VISIBLE_CONFIG}
                    drawDistance={280}
                    onStartReached={onEndReachedOlder}
                    onStartReachedThreshold={0.4}
                    ListHeaderComponent={listHeaderComponent}
                    renderItem={renderItem}
                  />

                  <RoomReactionOverlay
                    ref={reactionOverlayRef}
                    onSelect={dispatchReaction}
                    onHighlightChange={setHighlightState}
                  />

                  <RoomComposer
                    ref={composerRef}
                    mode="direct"
                    conversationId={chatId}
                    draft={draft}
                    getDraft={getDraft}
                    setDraft={setDraft}
                    clearDraft={clearDraft}
                    sendBlockMessage={sendBlockMessage}
                    composerBlocked={composerBlocked}
                    onReloadMessages={reloadMessages}
                    onOpenChatSettings={openSafetyNumber}
                    onRecordingLiveChange={setRecordingLive}
                    videoOverlayRef={videoOverlayRef}
                    autoFocusOnMount
                    discardVoiceOnBlur
                    testIDs={CHAT_COMPOSER_TEST_IDS}
                  />
                </>
              )}
            </View>
          </KeyboardAvoidingView>
        </View>
      </GestureDetector>
    </View>
  );
}

const styles = StyleSheet.create({
  safeArea: {
    flex: 1,
  },
  keyboardRoot: {
    flex: 1,
  },
  container: {
    flex: 1,
  },
  messageList: {
    padding: 16,
    gap: 12,
  },
  loadingOlderIndicator: {
    marginVertical: 12,
  },
  gestureFill: {
    flex: 1,
  },
});
