import { useFocusEffect } from "@react-navigation/native";
import * as Haptics from "expo-haptics";
import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef, useLayoutEffect,
  useState,
} from "react";
import { FlashList, type FlashListRef } from "@shopify/flash-list";
import { getMessageItemType } from "@/lib/ui/list-item-types";
import {
  ActivityIndicator,
  LayoutChangeEvent,
  PanResponder,
  Platform,
  StyleSheet,
  View,
} from "react-native";

import { TextInput } from "@/components/ui/activity-text-input";
import { DisappearingTimerBar } from "@/components/chat/disappearing-timer";
import { useKeyboardVerticalOffset } from "@/hooks/use-keyboard-vertical-offset";
import { GestureDetector } from "react-native-gesture-handler";
import {
  KeyboardAvoidingView,
  useKeyboardState,
} from "react-native-keyboard-controller";
import Animated, {
  cancelAnimation,
  Easing,
  interpolate,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  withTiming,
} from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { ChatMessageRow } from "@/components/chat/chat-message-row";
import { AttachmentButton } from "@/components/composer/attachment-button";
import { AttachmentMenu } from "@/components/composer/attachment-menu";
import { ComposerDraftInput } from "@/components/composer/composer-draft-input";
import { ComposerActionSlot } from "@/components/composer/composer-action-slot";
import { ComposerSendButton } from "@/components/composer/composer-send-button";
import { ErrorHandlerButton } from "@/components/error-handler-button";
import {
  HoldRecordControls,
  LOCK_DRAG_PX,
  type HoldRecordControlsHandle,
} from "@/components/hold-record-controls";
import { RecordingSlideMeter } from "@/components/recording-slide-meter";
import { ReactionPicker } from "@/components/reactions/reaction-picker";
import { ScreenTopAccent } from "@/components/screen-top-accent";
import { ThemedText } from "@/components/themed-text";
import { ScalePressable } from "@/components/ui/scale-pressable";
import { VideoMessage } from "@/components/video-message";
import { IdentityAlertBanner, identityBannerText } from "@/components/identity/identity-alert-banner";
import { BleMediaSpeedupModal } from "@/components/mesh/ble-media-speedup-modal";
import { FederatedDomainBadge } from "@/components/federation/federated-domain-badge";
import { MeshOfflineBanner } from "@/components/mesh/mesh-offline-banner";
import { useAttachmentSender } from "@/hooks/use-attachment-sender";
import { useMeshBleSpeedup } from "@/hooks/use-mesh-ble-speedup";
import { useComposerDraft } from "@/hooks/use-composer-draft";
import { useContactTrust } from "@/hooks/use-contact-trust";
import { useConversationMessages } from "@/hooks/use-conversation-messages";
import { useMessageRequests } from "@/hooks/use-message-requests";
import { useReactions } from "@/hooks/use-reactions";
import { useSwipeBackGesture } from "@/hooks/use-swipe-back";
import { useVideoRecorder } from "@/hooks/use-video-recorder";
import { useVoiceRecorder } from "@/hooks/use-voice-recorder";
import { localMessageToUi } from "@/lib/chat/local-message-ui";
import type { Message } from "@/lib/chat/types";
import { createStableMapper } from "@/lib/chat/stable-map";
import type { LocalMessage } from "@/lib/db/types";
import { isSendNotQueued } from "@/lib/session/send-errors";
import { VIDEO_RECORD_MAX_MS, VOICE_RECORD_MAX_MS } from "@/lib/config";
import {
  assertMessageTextWithinLimit,
  MAX_MESSAGE_TEXT_CHARS,
  MESSAGE_TOO_LONG_ERROR,
} from "@/lib/protocol/message-limits";
import { SendBlockedBanner, useComposerBlock } from "@/components/identity/send-blocked-banner";
import { useAppServices } from "@/lib/services/app-services-context";
import { useInputStore, type RecordMode } from "@/stores/input-store";
import { useRecordingStore } from "@/stores/recording-store";
import { READ_RECEIPTS_TOGGLE_ID, useSettingsStore } from "@/stores/settings-store";
import { useColors } from "@/stores/theme-store";
const HOLD_MS = 320;
const TAP_MAX_MS = 260;
/** Swipe FAB left by this distance (px) then release to cancel recording. */
const FAB_CANCEL_DRAG_PX = 100;

type ComposerMode = RecordMode;
const NO_REACTIONS: never[] = [];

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
  const [acceptedContactName, setAcceptedContactName] = useState<string | null>(null);
  const [requestActionBusy, setRequestActionBusy] = useState<"accept" | "reject" | "block" | null>(null);
  const [requestActionError, setRequestActionError] = useState<string | null>(null);
  const {
    groupedRequests,
    acceptSender,
    rejectSender,
    blockSender,
  } = useMessageRequests();
  const activeChatId = acceptedChatId || (id && id !== "" ? id : "");
  const isRequestMode = Boolean(requestSenderKey && !activeChatId);
  const matchingRequest = useMemo(() => {
    if (!requestSenderKey || activeChatId) return null;
    return groupedRequests.find((g) => g.senderKey === requestSenderKey) ?? null;
  }, [groupedRequests, requestSenderKey, activeChatId]);
  const chatId = activeChatId || "default";

  const [composerError, setComposerError] = useState<string | null>(null);
  const { syncService, conversationStore, mediaTransfer, contactTrust, hardwareKeys, federatedTrustStore } =
    useAppServices();
  const [activePlaybackId, setActivePlayback] = useState<string | null>(null);

  // The text is subscribed to by the input (and "has text" by ComposerActionSlot) only; this screen never re-renders for typing.
  const {
    draft,
    getDraft,
    setDraft,
    clearDraft,
  } = useComposerDraft(chatId);
  // GC-15: one record mode for every chat (default video), remembered across restarts.
  const composerMode = useInputStore((state) => state.recordMode);
  const toggleRecordMode = useInputStore((state) => state.toggleRecordMode);
  const recordHintSeen = useInputStore((state) => state.recordHintSeen);
  const markRecordHintSeen = useInputStore((state) => state.markRecordHintSeen);
  const sendVoiceMediaRef = useRef<
    (result: { uri: string; durationMs: number }) => Promise<void>
  >(async () => undefined);

  const voice = useVoiceRecorder({
    conversationId: chatId || "chat",
    maxDurationMs: VOICE_RECORD_MAX_MS,
    onMaxDuration: (r) => {
      void sendVoiceMediaRef.current(r);
    },
    onError: (m) => setComposerError(m),
  });
  const voiceRef = useRef(voice);
  useLayoutEffect(() => {
    voiceRef.current = voice;
  }, [voice]);

  const voiceRecordingActive = voice.isRecording;
  const voiceLocked = voice.isLocked;

  const sendVideoMediaRef = useRef<
    (result: { uri: string; durationMs: number }) => Promise<void>
  >(async () => undefined);

  const video = useVideoRecorder({
    conversationId: chatId || "chat",
    maxDurationMs: VIDEO_RECORD_MAX_MS,
    onMaxDuration: (r) => {
      void sendVideoMediaRef.current(r);
    },
    onError: (m) => setComposerError(m),
  });
  const videoHookRef = useRef(video);
  useLayoutEffect(() => {
    videoHookRef.current = video;
  }, [video]);

  const videoRecordingActive = video.isRecording;
  const videoLocked = video.isLocked;
  const videoSessionActive = video.sessionActive;

  const recordingLive = voiceRecordingActive || videoRecordingActive;
  const [dragY, setDragY] = useState(0);
  const [recordHudTick, setRecordHudTick] = useState(0);
  const [inputFocused, setInputFocused] = useState(false);
  const listRef = useRef<FlashListRef<Message>>(null);
  const inputRef = useRef<TextInput>(null);
  const holdRecordControlsRef = useRef<HoldRecordControlsHandle>(null);
  const slideCancelFabX = useSharedValue(0);
  const shellW = useSharedValue(260);
  const sweep = useSharedValue(0);
  const neonVisible = useSharedValue(0);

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
  const [pickerVisible, setPickerVisible] = useState(false);
  const [pickerAnchor, setPickerAnchor] = useState({ x: 0, y: 0 });
  const [pickerMessageId, setPickerMessageId] = useState<string | null>(null);
  const [highlightEmoji, setHighlightEmoji] = useState<string | null>(null);

  // N4-14: send E2EE 1:1 read receipts when viewing unread incoming messages in a normal chat.
  // Never sent in request mode or when the user disabled Read receipts in Settings.
  useEffect(() => {
    if (isRequestMode || !readReceiptsEnabled || !chatId || !syncService?.sendDirectReadReceipts) {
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
    for (const id of unreadIds) marked.add(id);
    void Promise.resolve(syncService.sendDirectReadReceipts(chatId, unreadIds)).catch(() => {
      for (const id of unreadIds) marked.delete(id);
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

  // Step 9: the contact's verified identity (MIK). A changed identity blocks sending; device
  // changes show a banner (alerts are always on).
  const { status: trustStatus, reload: reloadTrust } = useContactTrust(peerUserId || null);
  // Phase 2 round 0: one combined block (app gate, software-key fallback, contact identity changed /
  // re-keyed) greys out and disables send + record; the send path still enforces every rule.
  const peerSendBlock = trustStatus?.mikChanged ? "mik_changed" : (trustStatus?.sendBlocked ?? null);
  const composerBlocked = useComposerBlock(hardwareKeys, peerSendBlock);
  const sendBlockMessage = composerBlocked?.message ?? null;
  const identityBanner = useMemo(
    () => (trustStatus ? identityBannerText(contactName, trustStatus.unseenAlerts, trustStatus.mikChanged, "chat") : null),
    [contactName, trustStatus],
  );
  const acknowledgeIdentityAlerts = useCallback(async () => {
    if (!peerUserId) return;
    await contactTrust.acknowledge(peerUserId).catch(() => undefined);
    await reloadTrust();
  }, [contactTrust, peerUserId, reloadTrust]);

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

  // Unchanged rows keep their UI object, so ChatMessageRow (memo) and FlashList skip them.
  const toUiRef = useRef<((items: readonly LocalMessage[]) => ReturnType<typeof localMessageToUi>[]) | null>(null);
  const uiInputs = useRef({ contactName, reactionsByMessageId, attachments });
  // eslint-disable-next-line react-hooks/refs -- synchronous per-row identity cache (createStableMapper) keeps unchanged Message objects stable for FlashList/ChatMessageRow
  uiInputs.current = { contactName, reactionsByMessageId, attachments };
  // eslint-disable-next-line react-hooks/refs -- lazy singleton mapper initialized once per mount
  if (!toUiRef.current) {
    const inputsOf = (m: LocalMessage) => {
      const c = uiInputs.current;
      return [
        m,
        c.contactName,
        c.reactionsByMessageId[m.id] ?? NO_REACTIONS,
        m.attachmentId ? c.attachments[m.attachmentId] : undefined,
      ] as const;
    };
    toUiRef.current = createStableMapper<LocalMessage, ReturnType<typeof localMessageToUi>>(
      (m) => m.id,
      // eslint-disable-next-line react-hooks/refs -- inputsOf reads latest render inputs from uiInputs for the synchronous row cache
      inputsOf,
      // eslint-disable-next-line react-hooks/refs -- build reads latest render inputs from uiInputs for the synchronous row cache
      (m) => {
        const [, name, reactions, att] = inputsOf(m);
        return localMessageToUi(m, name, reactions, att);
      },
    );
  }
  // eslint-disable-next-line react-hooks/refs -- reading the initialized singleton mapper for useMemo
  const toUi = toUiRef.current;
  const messages = useMemo(
    () => toUi(localMessages),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the mapper reads these through uiInputs
    [toUi, localMessages, attachments, contactName, reactionsByMessageId],
  );

  const handleMessageLongPress = useCallback(
    (messageId: string, layout: { x: number; y: number }) => {
      setPickerMessageId(messageId);
      setPickerAnchor(layout);
      setPickerVisible(true);
    },
    [],
  );

  const handleReactionPress = useCallback(
    (messageId: string, emoji: string) => {
      if (!peerDeviceId) return;
      if (sendBlockMessage) {
        setComposerError(sendBlockMessage);
        return;
      }
      const msg = messages.find((m) => m.id === messageId);
      setHighlightEmoji(emoji);
      void sendReaction(
        messageId,
        emoji,
        peerDeviceId,
        msg?.serverEnvelopeId,
        msg?.clientId,
      );
      setTimeout(() => setHighlightEmoji(null), 500);
    },
    [messages, peerDeviceId, sendReaction, sendBlockMessage],
  );

  const onActivatePlayback = useCallback(
    (mid: string) => setActivePlayback(mid),
    [setActivePlayback],
  );
  const onDeactivatePlayback = useCallback((_mid: string) => {
    setActivePlayback(null);
  }, [setActivePlayback]);
  const onDownloadMedia = useCallback(
    (attachmentId: string) => {
      void mediaTransfer
        .downloadAttachment(attachmentId)
        .then(() => reloadMessages())
        .catch((e: unknown) => {
          setComposerError(
            e instanceof Error ? e.message : "Download failed.",
          );
        });
    },
    [mediaTransfer, reloadMessages],
  );
  const onMediaError = useCallback((m: string) => setComposerError(m), []);
  const bleSpeedup = useMeshBleSpeedup();
  const attachmentSender = useAttachmentSender({
    conversationId: chatId,
    blockedMessage: sendBlockMessage,
    onError: onMediaError,
    onProgress: () => void reloadMessages(),
  });
  const onEndReachedOlder = useCallback(() => {
    if (!hasMore || loadingOlder) return;
    void loadOlder();
  }, [hasMore, loadingOlder, loadOlder]);

  const swipeBackGesture = useSwipeBackGesture(!recordingLive);

  useEffect(() => {
    const id = requestAnimationFrame(() => {
      inputRef.current?.focus();
    });
    return () => cancelAnimationFrame(id);
  }, []);

  useEffect(() => {
    if (!inputFocused) {
      cancelAnimation(sweep);
      cancelAnimation(neonVisible);
      sweep.value = 0;
      neonVisible.value = 0;
      return;
    }
    neonVisible.value = 1;
    sweep.value = 0;
    sweep.value = withTiming(
      1,
      { duration: 480, easing: Easing.out(Easing.cubic) },
      (finished) => {
        "worklet";
        if (finished) {
          neonVisible.value = withTiming(0, { duration: 200 });
        }
      },
    );
  }, [inputFocused, sweep, neonVisible]);

  const neonBarStyle = useAnimatedStyle(() => {
    const barW = Math.max(28, shellW.value * 0.34);
    return {
      position: "absolute" as const,
      top: 0,
      left: 0,
      height: 3,
      width: barW,
      borderRadius: 2,
      opacity: neonVisible.value,
      backgroundColor: colors.accentGlow,
      shadowColor: colors.accentGlow,
      shadowOpacity: 0.9,
      shadowRadius: 10,
      shadowOffset: { width: 0, height: 0 },
      elevation: 4,
      transform: [
        {
          translateX: interpolate(
            sweep.value,
            [0, 1],
            [-barW, Math.max(0, shellW.value)],
          ),
        },
      ],
    };
  }, [colors.accentGlow, neonVisible, shellW, sweep]);

  const onInputShellLayout = useCallback(
    (e: LayoutChangeEvent) => {
      shellW.set(e.nativeEvent.layout.width);
    },
    [shellW],
  );

  const voiceLockedRef = useRef(false);

  useEffect(() => {
    voiceLockedRef.current = voiceLocked;
  }, [voiceLocked]);

  const videoLockedRef = useRef(false);
  useEffect(() => {
    videoLockedRef.current = videoLocked;
  }, [videoLocked]);

  const voiceRecordingLiveRef = useRef(false);
  const pressDownAt = useRef(0);
  const holdTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** True after the hold threshold fired (user held long enough to attempt capture). */
  const holdArmedRef = useRef(false);
  /** True once native recording has actually started. */
  const recordingLiveRef = useRef(false);
  const composerModeRef = useRef<ComposerMode>(composerMode);
  useLayoutEffect(() => {
    composerModeRef.current = composerMode;
  }, [composerMode]);

  const dismissError = useCallback(() => setComposerError(null), []);

  const resetComposerAfterSend = useCallback(() => {
    holdRecordControlsRef.current?.resetLayout();
    setDragY(0);
    holdArmedRef.current = false;
    recordingLiveRef.current = false;
    voiceRecordingLiveRef.current = false;
    useRecordingStore.getState().cancelRecording();
  }, []);

  const clearHoldTimer = useCallback(() => {
    if (holdTimerRef.current) {
      clearTimeout(holdTimerRef.current);
      holdTimerRef.current = null;
    }
  }, []);

  useFocusEffect(
    useCallback(() => {
      return () => {
        clearHoldTimer();
        useRecordingStore.getState().cancelRecording();
        if (voiceRecordingLiveRef.current) {
          voiceRecordingLiveRef.current = false;
          void voiceRef.current.discard();
        }
      };
    }, [clearHoldTimer]),
  );

  useEffect(() => {
    return () => {
      clearHoldTimer();
      useRecordingStore.getState().cancelRecording();
      void videoHookRef.current.discard();
    };
  }, [clearHoldTimer]);

  const prevMessageCount = useRef(messages.length);
  useEffect(() => {
    if (messages.length > prevMessageCount.current) {
      requestAnimationFrame(() => {
        listRef.current?.scrollToEnd({ animated: true });
      });
    }
    prevMessageCount.current = messages.length;
  }, [messages.length]);

  // Optimistic send: the text box clears and the bubble appears (pending) right away; the send
  // button stays live, so quick consecutive sends queue up in order on the SyncService.
  const sendTextMessage = useCallback(() => {
    const trimmedMessage = getDraft().trim();
    if (!trimmedMessage) return;
    if (sendBlockMessage) {
      setComposerError(sendBlockMessage);
      return;
    }
    try {
      assertMessageTextWithinLimit(trimmedMessage);
    } catch {
      setComposerError(MESSAGE_TOO_LONG_ERROR);
      return;
    }
    clearDraft();
    resetComposerAfterSend();
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    void syncService.sendOutgoing(chatId, trimmedMessage).catch((e: unknown) => {
      // Nothing was stored (no bubble): give the text back unless something new was typed.
      if (isSendNotQueued(e) && getDraft().length === 0) setDraft(trimmedMessage);
      setComposerError(e instanceof Error ? e.message : "Failed to send message.");
    });
  }, [
    getDraft,
    setDraft,
    chatId,
    clearDraft,
    syncService,
    resetComposerAfterSend,
    sendBlockMessage,
  ]);

  const sendVoiceMedia = useCallback(
    async (result: { uri: string; durationMs: number }) => {
      try {
        if (sendBlockMessage) {
          setComposerError(sendBlockMessage);
          return;
        }
        // The bubble shows up from the local insert (live updates); the composer is free now.
        resetComposerAfterSend();
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
        await syncService.sendOutgoingMedia(chatId, {
          uri: result.uri,
          kind: "voice",
          mimeType: "audio/mp4",
          durationMs: result.durationMs,
        });
        void reloadMessages();
      } catch (e) {
        setComposerError(
          e instanceof Error ? e.message : "Failed to send voice message.",
        );
      }
    },
    [
      chatId,
      sendBlockMessage,
      reloadMessages,
      resetComposerAfterSend,
      syncService,
    ],
  );
  useLayoutEffect(() => {
    sendVoiceMediaRef.current = sendVoiceMedia;
  }, [sendVoiceMedia]);

  const finishVoiceCapture = useCallback(async () => {
    voiceRecordingLiveRef.current = false;
    recordingLiveRef.current = false;
    holdArmedRef.current = false;
    const result = await voiceRef.current.finish();
    holdRecordControlsRef.current?.resetLayout();
    setDragY(0);
    if (result) await sendVoiceMedia(result);
    else resetComposerAfterSend();
  }, [resetComposerAfterSend, sendVoiceMedia]);

  const discardVoiceRecording = useCallback(async () => {
    voiceRecordingLiveRef.current = false;
    recordingLiveRef.current = false;
    holdArmedRef.current = false;
    await voiceRef.current.discard();
    setDragY(0);
    holdRecordControlsRef.current?.resetLayout();
    resetComposerAfterSend();
  }, [resetComposerAfterSend]);

  const onVoiceSlideCancel = useCallback(() => {
    void discardVoiceRecording();
  }, [discardVoiceRecording]);

  const startVoiceRecording = useCallback(async (): Promise<boolean> => {
    const ok = await voiceRef.current.start();
    if (ok) {
      voiceRecordingLiveRef.current = true;
      recordingLiveRef.current = true;
    }
    return ok;
  }, []);

  const sendVideoMedia = useCallback(
    async (result: { uri: string; durationMs: number }) => {
      try {
        if (sendBlockMessage) {
          setComposerError(sendBlockMessage);
          return;
        }
        // The bubble shows up from the local insert (live updates); the composer is free now.
        resetComposerAfterSend();
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
        await syncService.sendOutgoingMedia(chatId, {
          uri: result.uri,
          kind: "video",
          mimeType: "video/mp4",
          durationMs: result.durationMs,
        });
        void reloadMessages();
      } catch (e) {
        setComposerError(
          e instanceof Error ? e.message : "Failed to send video message.",
        );
      }
    },
    [
      chatId,
      sendBlockMessage,
      reloadMessages,
      resetComposerAfterSend,
      syncService,
    ],
  );
  useLayoutEffect(() => {
    sendVideoMediaRef.current = sendVideoMedia;
  }, [sendVideoMedia]);

  const finishVideoCapture = useCallback(async () => {
    recordingLiveRef.current = false;
    holdArmedRef.current = false;
    const result = await videoHookRef.current.finish();
    holdRecordControlsRef.current?.resetLayout();
    setDragY(0);
    if (result) await sendVideoMedia(result);
    else resetComposerAfterSend();
  }, [resetComposerAfterSend, sendVideoMedia]);

  const discardVideoRecording = useCallback(async () => {
    recordingLiveRef.current = false;
    holdArmedRef.current = false;
    await videoHookRef.current.discard();
    setDragY(0);
    holdRecordControlsRef.current?.resetLayout();
  }, []);

  const onVideoSlideCancel = useCallback(() => {
    void discardVideoRecording();
  }, [discardVideoRecording]);

  const startVideoRecording = useCallback(async (): Promise<boolean> => {
    const ok = await videoHookRef.current.start();
    if (ok) recordingLiveRef.current = true;
    return ok;
  }, []);

  useEffect(() => {
    if (!recordingLive) return;
    const id = setInterval(() => {
      setRecordHudTick((n) => n + 1);
      const ms = voiceRecordingActive
        ? voiceRef.current.elapsedMs
        : videoRecordingActive
          ? videoHookRef.current.elapsedMs
          : 0;
      useRecordingStore.getState().updateRecordingTime(ms);
    }, 200);
    return () => clearInterval(id);
  }, [recordingLive, voiceRecordingActive, videoRecordingActive]);



  const lockFromDrag = useCallback((dy: number) => {
    if (dy >= -LOCK_DRAG_PX || !recordingLiveRef.current) return;
    const mode = composerModeRef.current;
    if (mode === "voice" && !voiceRef.current.isLocked) {
      voiceRef.current.lock();
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
    } else if (mode === "video" && !videoHookRef.current.isLocked) {
      videoHookRef.current.lock();
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
    }
  }, []);

  const onComposerPressOut = useCallback(async () => {
    clearHoldTimer();
    const elapsed = Date.now() - pressDownAt.current;
    const mode = composerModeRef.current;

    if (mode === "voice" && voiceRecordingLiveRef.current) {
      if (voiceLockedRef.current) {
        holdArmedRef.current = false;
        return;
      }
      holdArmedRef.current = false;
      recordingLiveRef.current = false;
      await finishVoiceCapture();
      return;
    }

    if (
      mode === "video" &&
      videoSessionActive &&
      videoHookRef.current.isRecording
    ) {
      if (videoLockedRef.current) {
        holdArmedRef.current = false;
        return;
      }
      holdArmedRef.current = false;
      recordingLiveRef.current = false;
      await finishVideoCapture();
      return;
    }

    if (holdArmedRef.current && !recordingLiveRef.current) {
      holdArmedRef.current = false;
      await videoHookRef.current.discard();
      voiceRecordingLiveRef.current = false;
      await voiceRef.current.discard();
      return;
    }

    // GC-15: a quick tap switches video ⇄ voice (holding records).
    if (elapsed <= TAP_MAX_MS) toggleRecordMode();
  }, [
    clearHoldTimer,
    finishVoiceCapture,
    finishVideoCapture,
    videoSessionActive,
    toggleRecordMode,
  ]);

  const handlePanStart = useCallback(() => {
    const mode = composerModeRef.current;
    return mode === "voice" || mode === "video";
  }, []);
  const handlePanMoveShouldSet = useCallback(
    () => recordingLiveRef.current || holdArmedRef.current,
    [],
  );
  const handlePanGrant = useCallback(() => {
    slideCancelFabX.set(0);
    if (voiceLockedRef.current || videoLockedRef.current) return;
    useInputStore.getState().markRecordHintSeen();
    pressDownAt.current = Date.now();
    holdArmedRef.current = false;
    recordingLiveRef.current = false;
    setDragY(0);
    clearHoldTimer();
    holdTimerRef.current = setTimeout(async () => {
      holdTimerRef.current = null;
      holdArmedRef.current = true;
      const mode = composerModeRef.current;
      try {
        if (mode === "voice") {
          await startVoiceRecording();
          recordingLiveRef.current = true;
        } else if (mode === "video") {
          const ok = await startVideoRecording();
          recordingLiveRef.current = ok;
        }
      } catch {
        holdArmedRef.current = false;
        recordingLiveRef.current = false;
        void videoHookRef.current.discard();
        setComposerError("Recording could not start.");
      }
    }, HOLD_MS);
  }, [clearHoldTimer, slideCancelFabX, startVideoRecording, startVoiceRecording]);
  const handlePanMove = useCallback(
    (_: unknown, g: { dx: number; dy: number }) => {
      if (voiceLockedRef.current || videoLockedRef.current) return;
      if (!recordingLiveRef.current && !holdArmedRef.current) return;
      setDragY(g.dy);
      lockFromDrag(g.dy);
      if (
        recordingLiveRef.current &&
        !voiceLockedRef.current &&
        !videoLockedRef.current
      ) {
        slideCancelFabX.set(
          Math.max(-FAB_CANCEL_DRAG_PX * 1.25, Math.min(0, g.dx)),
        );
      }
    },
    [lockFromDrag, slideCancelFabX],
  );
  const handlePanEnd = useCallback(() => {
    const dx = slideCancelFabX.value;
    const shouldSlideCancel =
      recordingLiveRef.current &&
      !voiceLockedRef.current &&
      !videoLockedRef.current &&
      dx <= -FAB_CANCEL_DRAG_PX;
    slideCancelFabX.set(
      withSpring(0, {
        damping: 22,
        stiffness: 320,
      }),
    );
    setDragY(0);
    if (shouldSlideCancel) {
      const mode = composerModeRef.current;
      if (mode === "voice") {
        void discardVoiceRecording();
      } else if (mode === "video") {
        void discardVideoRecording();
      }
      return;
    }
    void onComposerPressOut();
  }, [discardVideoRecording, discardVoiceRecording, onComposerPressOut, slideCancelFabX]);

  const recordPanResponder = useMemo(
    () =>
      // eslint-disable-next-line react-hooks/refs -- PanResponder.create only stores event callbacks and does not invoke them during render
      PanResponder.create({
        onStartShouldSetPanResponder: handlePanStart,
        onMoveShouldSetPanResponder: handlePanMoveShouldSet,
        onPanResponderGrant: handlePanGrant,
        onPanResponderMove: handlePanMove,
        onPanResponderRelease: handlePanEnd,
        onPanResponderTerminate: handlePanEnd,
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- chatId re-creates the gesture when the chat changes
    [chatId, handlePanEnd, handlePanGrant, handlePanMove, handlePanMoveShouldSet, handlePanStart],
  );

  const recordElapsedMs = useMemo(() => {
    if (voiceRecordingActive) {
      void recordHudTick;
      return voice.elapsedMs;
    }
    if (videoRecordingActive) {
      void recordHudTick;
      return video.elapsedMs;
    }
    return 0;
  // eslint-disable-next-line react-hooks/exhaustive-deps -- recomputed on every HUD tick on purpose; elapsedMs is read from the live session
  }, [voiceRecordingActive, videoRecordingActive, recordHudTick]);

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
        senderUserId: matchingRequest?.senderUserId ?? (requestUserId || undefined),
        senderDeviceId: matchingRequest?.senderDeviceId ?? (requestDeviceId || ""),
        senderUsername:
          matchingRequest?.senderUsername ?? (requestUsername || name || undefined),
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

  const showVoiceRecordingMeter = voiceRecordingActive;
  const showVideoRecordingMeter = videoRecordingActive && !voiceRecordingActive;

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
              <Stack.Screen
                options={{
                  title: contactName,
                  headerBackTitle: "Chats",
                  headerStyle: { backgroundColor: colors.surfaceElevated },
                  headerTintColor: colors.text,
                  headerShadowVisible: false,
                }}
              />

              {Platform.OS !== "web" && videoSessionActive ? (
                <VideoMessage
                  ref={video.videoRef}
                  active={videoSessionActive}
                  elapsedMs={recordElapsedMs}
                />
              ) : null}

              {identityBanner ? (
                <IdentityAlertBanner
                  text={identityBanner}
                  onReview={openSafetyNumber}
                  onDismiss={() => void acknowledgeIdentityAlerts()}
                />
              ) : null}

              {isRequestMode ? (
                <>
                  <View style={styles.requestBody}>
                    <View
                      testID="chat-request-privacy-card"
                      style={[
                        styles.requestCard,
                        {
                          backgroundColor: colors.surfaceElevated,
                          borderColor: colors.surfaceBorder,
                        },
                      ]}
                    >
                      <ThemedText
                        type="defaultSemiBold"
                        style={[styles.requestCardTitle, { color: colors.text }]}
                        lightColor={colors.text}
                        darkColor={colors.text}
                      >
                        Message request from {contactName}
                      </ThemedText>
                      <ThemedText
                        style={[styles.requestCardBody, { color: colors.textSecondary }]}
                        lightColor={colors.textSecondary}
                        darkColor={colors.textSecondary}
                      >
                        Messages stay encrypted until you accept — no read receipts are sent and no media is downloaded.
                      </ThemedText>
                      {matchingRequest ? (
                        <View
                          style={[
                            styles.requestCountPill,
                            {
                              backgroundColor: colors.warningSurface,
                              borderColor: colors.warningBorder,
                            },
                          ]}
                        >
                          <ThemedText
                            style={[styles.requestCountText, { color: colors.warning }]}
                            lightColor={colors.warning}
                            darkColor={colors.warning}
                          >
                            {matchingRequest.count} pending {matchingRequest.count === 1 ? "message" : "messages"}
                          </ThemedText>
                        </View>
                      ) : null}
                      {requestActionError ? (
                        <ThemedText
                          style={[styles.requestErrorText, { color: colors.error }]}
                          lightColor={colors.error}
                          darkColor={colors.error}
                        >
                          {requestActionError}
                        </ThemedText>
                      ) : null}
                    </View>
                  </View>
                  <View
                    testID="chat-request-action-bar"
                    style={[
                      styles.requestActionBar,
                      {
                        borderTopColor: colors.surfaceBorder,
                        backgroundColor: colors.surfaceElevated,
                      },
                    ]}
                  >
                    <ScalePressable
                      testID="chat-request-accept-button"
                      accessibilityRole="button"
                      disabled={requestActionBusy !== null || !matchingRequest}
                      onPress={() => void handleAcceptRequest()}
                      style={[
                        styles.requestActionBtn,
                        {
                          backgroundColor: colors.primary,
                          borderColor: colors.primary,
                        },
                      ]}
                    >
                      <ThemedText
                        style={[styles.requestActionBtnText, { color: colors.onPrimary }]}
                        lightColor={colors.onPrimary}
                        darkColor={colors.onPrimary}
                      >
                        {requestActionBusy === "accept" ? "Accepting..." : "Accept"}
                      </ThemedText>
                    </ScalePressable>
                    <ScalePressable
                      testID="chat-request-reject-button"
                      accessibilityRole="button"
                      disabled={requestActionBusy !== null}
                      onPress={() => void handleRejectRequest()}
                      style={[
                        styles.requestActionBtn,
                        {
                          backgroundColor: colors.surface,
                          borderColor: colors.surfaceBorder,
                        },
                      ]}
                    >
                      <ThemedText
                        style={[styles.requestActionBtnText, { color: colors.text }]}
                        lightColor={colors.text}
                        darkColor={colors.text}
                      >
                        {requestActionBusy === "reject" ? "Rejecting..." : "Reject"}
                      </ThemedText>
                    </ScalePressable>
                    <ScalePressable
                      testID="chat-request-block-button"
                      accessibilityRole="button"
                      disabled={requestActionBusy !== null}
                      onPress={() => void handleBlockRequest()}
                      style={[
                        styles.requestActionBtn,
                        {
                          backgroundColor: colors.errorSurface,
                          borderColor: colors.errorBorder,
                        },
                      ]}
                    >
                      <ThemedText
                        style={[styles.requestActionBtnText, { color: colors.error }]}
                        lightColor={colors.error}
                        darkColor={colors.error}
                      >
                        {requestActionBusy === "block" ? "Blocking..." : "Block"}
                      </ThemedText>
                    </ScalePressable>
                  </View>
                </>
              ) : (
                <>
              <FederatedDomainBadge serverDomain={peerServerDomain} unwitnessedWarning={peerUnwitnessedKt} testID="chat-federated-badge" />
              <DisappearingTimerBar conversationId={chatId} isGroup={false} testIDPrefix="chat" />

              <FlashList
                ref={listRef}
                testID="chat-message-list"
                data={messages}
                keyExtractor={(item) => item.id}
                getItemType={getMessageItemType}
                contentContainerStyle={styles.messageList}
                keyboardShouldPersistTaps="handled"
                maintainVisibleContentPosition={{
                  startRenderingFromBottom: true,
                  autoscrollToBottomThreshold: 40,
                  animateAutoScrollToBottom: true,
                }}
                drawDistance={280}
                onStartReached={onEndReachedOlder}
                onStartReachedThreshold={0.4}
                ListHeaderComponent={
                  loadingOlder ? (
                    <ActivityIndicator style={{ marginVertical: 12 }} />
                  ) : null
                }
                renderItem={({ item }) => (
                  <ChatMessageRow
                    item={item}
                    currentUserId={currentUserId}
                    isActive={activePlaybackId === item.id}
                    highlightEmoji={
                      pickerMessageId === item.id ? highlightEmoji : null
                    }
                    onLongPress={handleMessageLongPress}
                    onReactionPress={handleReactionPress}
                    onActivatePlayback={onActivatePlayback}
                    onDeactivatePlayback={onDeactivatePlayback}
                    onDownloadMedia={onDownloadMedia}
                    onMediaError={onMediaError}
                    showReadReceipts={readReceiptsEnabled}
                  />
                )}
              />

              <ReactionPicker
                visible={pickerVisible}
                anchorX={pickerAnchor.x}
                anchorY={pickerAnchor.y}
                onClose={() => setPickerVisible(false)}
                onSelect={(emoji) => {
                  if (sendBlockMessage) {
                    setPickerVisible(false);
                    setComposerError(sendBlockMessage);
                    return;
                  }
                  if (pickerMessageId && peerDeviceId) {
                    const msg = messages.find((m) => m.id === pickerMessageId);
                    setHighlightEmoji(emoji);
                    void sendReaction(
                      pickerMessageId,
                      emoji,
                      peerDeviceId,
                      msg?.serverEnvelopeId,
                      msg?.clientId,
                    );
                    setTimeout(() => setHighlightEmoji(null), 500);
                  }
                }}
              />

              <MeshOfflineBanner />
              <SendBlockedBanner source={hardwareKeys} block={composerBlocked} />
              <View
                style={[
                  styles.composerShell,
                  {
                    borderTopColor: colors.surfaceBorder,
                    backgroundColor: colors.surfaceElevated,
                  },
                ]}
              >
                <ErrorHandlerButton
                  message={composerError}
                  onDismiss={dismissError}
                />
                <View style={styles.inputRow}>
                  <View
                    style={[
                      styles.inputShell,
                      recordingLive && styles.inputShellRecording,
                      {
                        borderColor: colors.inputBorder,
                        backgroundColor: colors.inputFill,
                      },
                    ]}
                    onLayout={onInputShellLayout}
                  >
                    {showVoiceRecordingMeter ? (
                      <RecordingSlideMeter
                        variant="voice"
                        locked={voiceLocked}
                        elapsedMs={recordElapsedMs}
                        onSlideCancel={onVoiceSlideCancel}
                      />
                    ) : showVideoRecordingMeter ? (
                      <RecordingSlideMeter
                        variant="video"
                        locked={videoLocked}
                        elapsedMs={recordElapsedMs}
                        onSlideCancel={onVideoSlideCancel}
                      />
                    ) : (
                      <>
                        {inputFocused ? (
                          <View pointerEvents="auto" style={styles.neonClip}>
                            <Animated.View style={neonBarStyle} />
                          </View>
                        ) : null}
                        <ComposerDraftInput
                          ref={inputRef}
                          testID="chat-composer-input"
                          style={[
                            styles.input,
                            {
                              color: colors.text,
                            },
                          ]}
                          placeholder="Type a message..."
                          placeholderTextColor={colors.textMuted}
                          draft={draft}
                          maxLength={MAX_MESSAGE_TEXT_CHARS}
                          onChangeDraft={setDraft}
                          onFocus={() => setInputFocused(true)}
                          onBlur={() => setInputFocused(false)}
                        />
                      </>
                    )}
                  </View>
                  {/* GC-15: text box → attach → one button that morphs (send / record video / record voice). */}
                  {!recordingLive ? (
                    <View style={styles.attachSlot}>
                      <AttachmentButton
                        onPress={attachmentSender.openMenu}
                        busy={attachmentSender.busy}
                        disabled={!!sendBlockMessage}
                        disabledReason={sendBlockMessage ?? undefined}
                        color={colors.surfaceElevated}
                        iconColor={colors.textMuted}
                        testID="chat-composer-attach"
                      />
                    </View>
                  ) : null}
                  <View style={styles.actionSlot}>
                    <ComposerActionSlot
                      draft={draft}
                      recordingLive={recordingLive}
                      sendBlockMessage={sendBlockMessage}
                      recordHintSeen={recordHintSeen}
                      onDismissRecordHint={markRecordHintSeen}
                      recordHintTestID="chat-record-hint"
                      renderRecordControls={() => (
                        <HoldRecordControls
                          ref={holdRecordControlsRef}
                          onSwitchMode={toggleRecordMode}
                          mode={composerMode}
                          recording={recordingLive}
                          locked={
                            composerMode === "voice" ? voiceLocked : videoLocked
                          }
                          dragY={dragY}
                          elapsedMs={recordElapsedMs}
                          maxDurationMs={
                            composerMode === "video"
                              ? VIDEO_RECORD_MAX_MS
                              : VOICE_RECORD_MAX_MS
                          }
                          hideFloatingTimer={
                            showVoiceRecordingMeter || showVideoRecordingMeter
                          }
                          panHandlers={recordPanResponder.panHandlers}
                          onSendLocked={() => {
                            if (composerMode === "voice") {
                              void finishVoiceCapture();
                            } else {
                              void finishVideoCapture();
                            }
                          }}
                          slideFabX={slideCancelFabX}
                          accentColor={colors.primary}
                          iconColor={colors.onPrimary}
                        />
                      )}
                      renderSendButton={() => (
                        <ComposerSendButton
                          onPress={sendTextMessage}
                          color={colors.primary}
                          iconColor={colors.onPrimary}
                          disabled={!!sendBlockMessage}
                          disabledReason={sendBlockMessage ?? undefined}
                          testID="chat-composer-send"
                        />
                      )}
                    />
                  </View>
                </View>
                <AttachmentMenu
                  visible={attachmentSender.menuVisible}
                  onSelect={(source) =>
                    bleSpeedup.runOrPrompt(() => attachmentSender.choose(source))
                  }
                  onClose={attachmentSender.closeMenu}
                  testIDPrefix="chat-attach"
                />
                <BleMediaSpeedupModal
                  visible={bleSpeedup.visible}
                  peerLabel={bleSpeedup.peerLabel}
                  pairing={bleSpeedup.pairing}
                  onPairAndUpgrade={() => void bleSpeedup.onPairAndUpgrade()}
                  onContinueBle={bleSpeedup.onContinueBle}
                />
              </View>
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
  requestBody: {
    flex: 1,
    justifyContent: "center",
    paddingHorizontal: 20,
  },
  requestCard: {
    padding: 20,
    borderRadius: 18,
    borderWidth: 1,
    gap: 10,
  },
  requestCardTitle: {
    fontSize: 17,
  },
  requestCardBody: {
    fontSize: 14,
    lineHeight: 20,
  },
  requestCountPill: {
    alignSelf: "flex-start",
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 999,
    borderWidth: 1,
    marginTop: 2,
  },
  requestCountText: {
    fontSize: 12,
    fontWeight: "700",
  },
  requestErrorText: {
    fontSize: 13,
    marginTop: 4,
  },
  requestActionBar: {
    flexDirection: "row",
    gap: 10,
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  requestActionBtn: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    paddingVertical: 12,
    borderRadius: 14,
    borderWidth: 1,
  },
  requestActionBtnText: {
    fontSize: 14,
    fontWeight: "700",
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
  videoLabel: {
    fontSize: 0,
    marginTop: 1,
  },
  composerShell: {
    borderTopWidth: 1,
    paddingHorizontal: 12,
    paddingTop: 8,
    paddingBottom: 10,
    zIndex: 14,
    elevation: 14,
  },
  inputRow: {
    flexDirection: "row",
    alignItems: "flex-end",
    position: "relative",
    backgroundColor: "transparent",
  },
  inputShell: {
    flex: 1,
    marginRight: 6,
    minHeight: 44,
    justifyContent: "center",
    borderWidth: 1.5,
    borderRadius: 22,
    overflow: "hidden",
    position: "relative",
  },
  inputShellRecording: {
    marginRight: 52,
  },
  attachSlot: {
    marginRight: 52,
  },
  neonClip: {
    ...StyleSheet.absoluteFill,
    borderRadius: 20,
    overflow: "hidden",
    zIndex: 1,
    pointerEvents: "box-none",
  },
  input: {
    borderRadius: 20,
    paddingHorizontal: 14,
    paddingVertical: 10,
    fontSize: 16,
    backgroundColor: "transparent",
    minHeight: 40,
    zIndex: 2,
  },
  actionSlot: {
    position: "absolute",
    right: 0,
    bottom: 0,
    zIndex: 16,
    elevation: 16,
  },
  actionFab: {
    width: 44,
    height: 44,
    borderRadius: 22,
    justifyContent: "center",
    alignItems: "center",
    shadowOpacity: 0.18,
    shadowRadius: 6,
    shadowOffset: { width: 0, height: 2 },
    elevation: 3,
  },
  gestureFill: {
    flex: 1,
  },
});
