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

import { DisappearingTimerBar } from "@/components/chat/disappearing-timer";
import { useKeyboardVerticalOffset } from "@/hooks/use-keyboard-vertical-offset";
import { GestureDetector } from "react-native-gesture-handler";
import {
  KeyboardAvoidingView,
  useKeyboardState,
} from "react-native-keyboard-controller";
import Animated, {
  Easing,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  withTiming,
  cancelAnimation,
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
import { useUnseenIdentityAlerts } from "@/hooks/use-contact-trust";
import { useConversationMessages } from "@/hooks/use-conversation-messages";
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
import {
  useInputStore,
  type RecordMode,
} from "@/stores/input-store";
import { useRecordingStore } from "@/stores/recording-store";
import { useColors } from "@/stores/theme-store";
import { useSettingsStore } from "@/stores/settings-store";

const HOLD_MS = 320;
const TAP_MAX_MS = 260;
const FAB_CANCEL_DRAG_PX = 100;

type ComposerMode = RecordMode;
const NO_REACTIONS: never[] = [];

export default function GroupRoomScreen() {
  const { id, name } = useLocalSearchParams<{ id: string; name?: string }>();
  const groupId = id || "";
  const title = name || "Group";

  const { syncService, groupStore, mediaTransfer, contactTrust, hardwareKeys, groupSenderKeyService, federatedTrustStore } = useAppServices();
  const strictGroups = useSettingsStore((s) => s.toggles["group-unverified-block"] === true);
  const [unverifiedBlock, setUnverifiedBlock] = useState<string | null>(null);
  const [needsConfirm, setNeedsConfirm] = useState(false);
  const [homeServerDomain, setHomeServerDomain] = useState<string | null>(null);
  const [groupUnwitnessedKt, setGroupUnwitnessedKt] = useState(false);
  // Phase 2 round 0: this phone may not send (app gate, software-key fallback) → send + record are
  // greyed out and disabled. A member whose identity changed does not block the group (the
  // sender-key fan-out skips them), so no peer block here.
  const composerBlocked = useComposerBlock(hardwareKeys);
  const sendBlockMessage = unverifiedBlock ?? composerBlocked?.message ?? null;
  const router = useRouter();
  const colors = useColors();
  const insets = useSafeAreaInsets();
  // The keyboard already covers the gesture bar, so drop the bottom inset while it is open.
  const keyboardVisible = useKeyboardState((state) => state.isVisible);
  const {
    ref: keyboardRef,
    onLayout: onKeyboardLayout,
    offset: keyboardVerticalOffset,
  } = useKeyboardVerticalOffset();

  const [composerError, setComposerError] = useState<string | null>(null);
  const [dragY, setDragY] = useState(0);
  const [recordHudTick, setRecordHudTick] = useState(0);
  const [inputFocused, setInputFocused] = useState(false);
  const [pickerVisible, setPickerVisible] = useState(false);
  const [pickerAnchor, setPickerAnchor] = useState({ x: 0, y: 0 });
  const [pickerMessageId, setPickerMessageId] = useState<string | null>(null);
  const [highlightEmoji, setHighlightEmoji] = useState<string | null>(null);
  const [receiptLabels, setReceiptLabels] = useState<
    Record<string, { label: string; info: string }>
  >({});
  const [expandedReceiptId, setExpandedReceiptId] = useState<string | null>(
    null,
  );

  // The text is subscribed to by the input (and "has text" by ComposerActionSlot) only; this screen never re-renders for typing.
  const {
    draft,
    getDraft,
    setDraft,
    clearDraft,
  } = useComposerDraft(groupId);
  // GC-15: one record mode for every chat (default video), remembered across restarts.
  const composerMode = useInputStore((s) => s.recordMode);
  const toggleRecordMode = useInputStore((s) => s.toggleRecordMode);
  const recordHintSeen = useInputStore((s) => s.recordHintSeen);
  const markRecordHintSeen = useInputStore((s) => s.markRecordHintSeen);

  const {
    messages: localMessages,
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

  // Step 9: members' identity alerts (device changes, changed identity → not sent group messages).
  const [memberList, setMemberList] = useState<{ userId: string; username: string }[]>([]);
  useEffect(() => {
    if (!groupId) return;
    let cancelled = false;
    void (async () => {
      const list = ((await groupStore.listMembers(groupId, true).catch(() => [])) ?? []).filter((m) => m.userId !== currentUserId);
      if (!cancelled) setMemberList(list.map((m) => ({ userId: m.userId, username: m.username })));
    })();
    return () => {
      cancelled = true;
    };
  }, [groupId, groupStore, currentUserId]);
  const memberAlerts = useUnseenIdentityAlerts(memberList.map((m) => m.userId));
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
    const text = identityBannerText(first.username || "A member", alerts, alerts.some((x) => x.kind === "contact_mik_changed"), "group");
    if (!text) return null;
    const more = withAlerts.length - 1;
    return {
      userId: first.userId,
      others: withAlerts.map((m) => m.userId),
      text: more > 0 ? { ...text, body: `${text.body} (${more} more ${more === 1 ? "member" : "members"} also changed.)` } : text,
    };
  }, [memberAlerts, memberList]);

  useEffect(() => {
    if (!groupId) return;
    let cancelled = false;
    void (async () => {
      const group = await groupStore.getGroup(groupId).catch(() => null);
      const hDom = group?.homeServerDomain ?? null;
      setHomeServerDomain(hDom);
      if (hDom && federatedTrustStore) {
        const pin = await federatedTrustStore.get(hDom).catch(() => null);
        setGroupUnwitnessedKt((pin?.ktWitnessQuorum ?? 0) === 0);
      } else {
        setGroupUnwitnessedKt(false);
      }
      const mine = (await groupStore.listMembers(groupId, true).catch(() => [])) ?? [];
      if (cancelled) return;
      setNeedsConfirm(!!group && group.membershipConfirmed === false && group.myRole === "admin" && mine.length > 0);
      if (!strictGroups) {
        setUnverifiedBlock(null);
        return;
      }
      for (const m of mine) {
        if (m.userId === currentUserId || m.reviewState !== "pending") continue;
        const status = await contactTrust.status(m.userId).catch(() => null);
        if (!status?.verified) {
          if (!cancelled) setUnverifiedBlock(`Review ${m.username || "the new member"} before sending. Their safety number is not verified.`);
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
    if (!groupId || typeof groupSenderKeyService.insertSystemNotice !== "function") return;
    for (const m of memberList) {
      const alerts = memberAlerts[m.userId] ?? [];
      const changed = alerts.find((a) => a.kind === "contact_mik_changed" || a.kind === "contact_identity_key_changed");
      if (!changed) continue;
      void groupSenderKeyService.insertSystemNotice(
        groupId,
        `${m.username || "A member"}'s safety number changed.`,
        `keychg:${groupId}:${m.userId}:${changed.key}`,
      );
    }
  }, [groupId, groupSenderKeyService, memberAlerts, memberList]);

  const [activePlaybackId, setActivePlayback] = useState<string | null>(null);

  const listRef = useRef<FlashListRef<Message>>(null);
  const holdRecordControlsRef = useRef<HoldRecordControlsHandle>(null);
  const pressDownAt = useRef(0);
  const holdTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const holdArmedRef = useRef(false);
  const recordingLiveRef = useRef(false);
  const composerModeRef = useRef<ComposerMode>(composerMode);
  useLayoutEffect(() => {
    composerModeRef.current = composerMode;
  }, [composerMode]);

  const slideCancelFabX = useSharedValue(0);
  const shellW = useSharedValue(260);
  const sweep = useSharedValue(0);
  const neonVisible = useSharedValue(0);

  const sendVoiceResult = useCallback(
    async (result: { uri: string; durationMs: number }) => {
      if (!groupId) return;
      if (sendBlockMessage) {
        setComposerError(sendBlockMessage);
        return;
      }
      try {
        // The bubble shows up from the local insert (live updates).
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
        await syncService.sendGroupOutgoingMedia(groupId, {
          uri: result.uri,
          kind: "voice",
          mimeType: "audio/mp4",
          durationMs: result.durationMs,
        });
        clearDraft();
        void reloadMessages();
      } catch (e) {
        setComposerError(
          e instanceof Error ? e.message : "Failed to send voice message.",
        );
      }
    },
    [groupId, syncService, clearDraft, reloadMessages, sendBlockMessage],
  );

  const voice = useVoiceRecorder({
    conversationId: groupId || "group",
    maxDurationMs: VOICE_RECORD_MAX_MS,
    onMaxDuration: (r) => {
      void sendVoiceResult(r);
    },
    onError: (m) => setComposerError(m),
  });
  const voiceRef = useRef(voice);
  useLayoutEffect(() => {
    voiceRef.current = voice;
  }, [voice]);

  const sendVideoResult = useCallback(
    async (result: { uri: string; durationMs: number }) => {
      if (!groupId) return;
      if (sendBlockMessage) {
        setComposerError(sendBlockMessage);
        return;
      }
      try {
        // The composer is free right away; the bubble shows up from the local insert.
        holdRecordControlsRef.current?.resetLayout();
        setDragY(0);
        holdArmedRef.current = false;
        recordingLiveRef.current = false;
        useRecordingStore.getState().cancelRecording();
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
        await syncService.sendGroupOutgoingMedia(groupId, {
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
    [groupId, syncService, reloadMessages, sendBlockMessage],
  );

  const video = useVideoRecorder({
    conversationId: groupId || "group",
    maxDurationMs: VIDEO_RECORD_MAX_MS,
    onMaxDuration: (r) => {
      void sendVideoResult(r);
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

  const recordingLive = voice.isRecording || videoRecordingActive;
  const swipeBackGesture = useSwipeBackGesture(!recordingLive);

  // Unchanged rows keep their UI object, so ChatMessageRow (memo) and FlashList skip them.
  const toUiRef = useRef<((items: readonly LocalMessage[]) => ReturnType<typeof localMessageToUi>[]) | null>(null);
  const uiInputs = useRef({ reactionsByMessageId, attachments });
  // eslint-disable-next-line react-hooks/refs -- synchronous per-row identity cache (createStableMapper) keeps unchanged Message objects stable for FlashList/ChatMessageRow
  uiInputs.current = { reactionsByMessageId, attachments };
  // eslint-disable-next-line react-hooks/refs -- lazy singleton mapper initialized once per mount
  if (!toUiRef.current) {
    const inputsOf = (m: LocalMessage) => {
      const c = uiInputs.current;
      return [
        m,
        c.reactionsByMessageId[m.id] ?? NO_REACTIONS,
        m.attachmentId ? c.attachments[m.attachmentId] : null,
      ] as const;
    };
    toUiRef.current = createStableMapper<LocalMessage, ReturnType<typeof localMessageToUi>>(
      (m) => m.id,
      // eslint-disable-next-line react-hooks/refs -- inputsOf reads latest render inputs from uiInputs for the synchronous row cache
      inputsOf,
      // eslint-disable-next-line react-hooks/refs -- build reads latest render inputs from uiInputs for the synchronous row cache
      (m) => {
        const [, reactions, att] = inputsOf(m);
        return localMessageToUi(
          m,
          m.direction === "outgoing"
            ? "You"
            : m.senderDeviceId === "system"
              ? "System"
              : (m.senderUserId ?? m.senderDeviceId).slice(0, 8),
          reactions,
          att,
        );
      },
    );
  }
  // eslint-disable-next-line react-hooks/refs -- reading the initialized singleton mapper for useMemo
  const toUi = toUiRef.current;
  const messages = useMemo(
    () => toUi(localMessages),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the mapper reads these through uiInputs
    [toUi, localMessages, attachments, reactionsByMessageId],
  );

  // Each incoming message is marked read (and its read receipt sent) once per screen visit — not
  // again on every list refresh, which used to re-send receipts for the whole page each time.
  const markedReadRef = useRef<{ groupId: string; ids: Set<string> }>({ groupId, ids: new Set() });
  useLayoutEffect(() => {
    if (markedReadRef.current.groupId !== groupId) {
      markedReadRef.current = { groupId, ids: new Set() };
    }
  }, [groupId]);

  // Group receipt aggregates for outgoing text
  useEffect(() => {
    if (!groupId) return;
    let cancelled = false;
    void (async () => {
      const next: Record<string, { label: string; info: string }> = {};
      const members = ((await groupStore.listMembers(groupId, true)) ?? []).filter(
        (m) => m.userId !== currentUserId,
      );
      for (const m of localMessages) {
        if (m.direction !== "outgoing" || m.kind !== "text") continue;
        const agg = await syncService.getGroupReceiptAggregate(
          groupId,
          m.clientId,
        );
        if (!agg) continue;
        const deliveredAll =
          members.length > 0 &&
          members.every((mem) => agg.deliveredUserIds.includes(mem.userId));
        const label = deliveredAll
          ? `Delivered to all · Read by ${agg.readUserIds.length}`
          : `Delivered ${agg.deliveredUserIds.length}/${members.length} · Read ${agg.readUserIds.length}`;
        const nameFor = (uid: string) =>
          members.find((mem) => mem.userId === uid)?.username ?? uid.slice(0, 8);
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
        setReceiptLabels((prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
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
      if (unread.length && !cancelled) {
        for (const u of unread) marked.add(u.clientMessageId);
        void Promise.resolve(syncService.markGroupMessagesRead(groupId, unread)).catch(() => {
          // Not sent (offline / locked): allow another try on a later refresh.
          for (const u of unread) marked.delete(u.clientMessageId);
        });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [groupId, localMessages, groupStore, syncService, currentUserId]);

  const prevMessageCount = useRef(messages.length);
  useEffect(() => {
    if (messages.length > prevMessageCount.current) {
      requestAnimationFrame(() => {
        listRef.current?.scrollToEnd({ animated: true });
      });
    }
    prevMessageCount.current = messages.length;
  }, [messages.length]);

  useEffect(() => {
    if (!inputFocused) {
      cancelAnimation(sweep);
      cancelAnimation(neonVisible);
      neonVisible.value = 0;
      return;
    }
    neonVisible.value = 1;
    sweep.value = 0;
    sweep.value = withTiming(1, { duration: 1600, easing: Easing.linear }, () => {
      neonVisible.value = withTiming(0, { duration: 200 });
    });
  }, [inputFocused, sweep, neonVisible]);

  const neonBarStyle = useAnimatedStyle(() => ({
    position: "absolute" as const,
    left: 0,
    top: 0,
    bottom: 0,
    width: 48,
    transform: [{ translateX: (shellW.value + 48) * sweep.value - 48 }],
    opacity: neonVisible.value,
    backgroundColor: colors.accentGlow ?? colors.tint,
  }));

  const onInputShellLayout = useCallback(
    (e: LayoutChangeEvent) => {
      shellW.set(e.nativeEvent.layout.width);
    },
    [shellW],
  );

  const dismissError = useCallback(() => setComposerError(null), []);

  const resetComposerAfterSend = useCallback(() => {
    holdRecordControlsRef.current?.resetLayout();
    setDragY(0);
    holdArmedRef.current = false;
    recordingLiveRef.current = false;
    useRecordingStore.getState().cancelRecording();
  }, []);

  const clearHoldTimer = useCallback(() => {
    if (holdTimerRef.current) {
      clearTimeout(holdTimerRef.current);
      holdTimerRef.current = null;
    }
  }, []);

  // Optimistic send: the text box clears and the bubble appears (pending) right away; the send
  // button stays live, so quick consecutive sends queue up in order on the SyncService.
  const sendTextMessage = useCallback(() => {
    const trimmed = getDraft().trim();
    if (!trimmed || !groupId) return;
    if (sendBlockMessage) {
      setComposerError(sendBlockMessage);
      return;
    }
    try {
      assertMessageTextWithinLimit(trimmed);
    } catch {
      setComposerError(MESSAGE_TOO_LONG_ERROR);
      return;
    }
    clearDraft();
    resetComposerAfterSend();
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    void syncService
      .sendGroupOutgoing(groupId, trimmed)
      .then(() => groupStore.touchPreview(groupId, trimmed.slice(0, 120), Date.now()))
      .catch((e: unknown) => {
        // Nothing was stored (no bubble): give the text back unless something new was typed.
        if (isSendNotQueued(e) && getDraft().length === 0) setDraft(trimmed);
        setComposerError(e instanceof Error ? e.message : "Failed to send message.");
      });
  }, [
    getDraft,
    setDraft,
    groupId,
    syncService,
    clearDraft,
    resetComposerAfterSend,
    groupStore,
    sendBlockMessage,
  ]);

  const finishAndSendVoice = useCallback(async () => {
    recordingLiveRef.current = false;
    holdArmedRef.current = false;
    const result = await voiceRef.current.finish();
    holdRecordControlsRef.current?.resetLayout();
    setDragY(0);
    if (result) await sendVoiceResult(result);
    else resetComposerAfterSend();
  }, [sendVoiceResult, resetComposerAfterSend]);

  const discardVoice = useCallback(async () => {
    recordingLiveRef.current = false;
    holdArmedRef.current = false;
    await voiceRef.current.discard();
    holdRecordControlsRef.current?.resetLayout();
    setDragY(0);
    resetComposerAfterSend();
  }, [resetComposerAfterSend]);

  const finishVideoCapture = useCallback(async () => {
    recordingLiveRef.current = false;
    holdArmedRef.current = false;
    const result = await videoHookRef.current.finish();
    holdRecordControlsRef.current?.resetLayout();
    setDragY(0);
    if (result) await sendVideoResult(result);
    else resetComposerAfterSend();
  }, [resetComposerAfterSend, sendVideoResult]);

  const discardVideoRecording = useCallback(async () => {
    recordingLiveRef.current = false;
    holdArmedRef.current = false;
    await videoHookRef.current.discard();
    setDragY(0);
    holdRecordControlsRef.current?.resetLayout();
    resetComposerAfterSend();
  }, [resetComposerAfterSend]);

  const startVideoRecording = useCallback(async (): Promise<boolean> => {
    const ok = await videoHookRef.current.start();
    if (ok) recordingLiveRef.current = true;
    return ok;
  }, []);

  useEffect(() => {
    if (!recordingLive) return;
    const id = setInterval(() => {
      setRecordHudTick((n) => n + 1);
      const ms = voice.isRecording
        ? voice.elapsedMs
        : videoRecordingActive
          ? videoHookRef.current.elapsedMs
          : 0;
      useRecordingStore.getState().updateRecordingTime(ms);
    }, 200);
    return () => clearInterval(id);
  }, [recordingLive, voice.isRecording, voice.elapsedMs, videoRecordingActive]);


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

    if (mode === "voice" && voiceRef.current.isRecording) {
      if (voiceRef.current.isLocked) {
        holdArmedRef.current = false;
        return;
      }
      holdArmedRef.current = false;
      recordingLiveRef.current = false;
      await finishAndSendVoice();
      return;
    }

    if (mode === "video" && videoSessionActive && videoHookRef.current.isRecording) {
      if (videoHookRef.current.isLocked) {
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
      await voiceRef.current.discard();
      return;
    }

    // GC-15: a quick tap switches video ⇄ voice (holding records).
    if (elapsed <= TAP_MAX_MS) toggleRecordMode();
  }, [
    clearHoldTimer,
    finishAndSendVoice,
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
    if (voiceRef.current.isLocked || videoHookRef.current.isLocked) return;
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
          const ok = await voiceRef.current.start();
          recordingLiveRef.current = ok;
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
  }, [clearHoldTimer, slideCancelFabX, startVideoRecording]);
  const handlePanMove = useCallback(
    (_: unknown, g: { dx: number; dy: number }) => {
      if (voiceRef.current.isLocked || videoHookRef.current.isLocked) return;
      if (!recordingLiveRef.current && !holdArmedRef.current) return;
      setDragY(g.dy);
      lockFromDrag(g.dy);
      if (
        recordingLiveRef.current &&
        !voiceRef.current.isLocked &&
        !videoHookRef.current.isLocked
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
      !voiceRef.current.isLocked &&
      !videoHookRef.current.isLocked &&
      dx <= -FAB_CANCEL_DRAG_PX;
    slideCancelFabX.set(withSpring(0, { damping: 22, stiffness: 320 }));
    setDragY(0);
    if (shouldSlideCancel) {
      const mode = composerModeRef.current;
      if (mode === "voice") void discardVoice();
      else if (mode === "video") void discardVideoRecording();
      return;
    }
    void onComposerPressOut();
  }, [discardVideoRecording, discardVoice, onComposerPressOut, slideCancelFabX]);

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
    // eslint-disable-next-line react-hooks/exhaustive-deps -- groupId re-creates the gesture when the group changes
    [groupId, handlePanEnd, handlePanGrant, handlePanMove, handlePanMoveShouldSet, handlePanStart],
  );

  const recordElapsedMs = useMemo(() => {
    void recordHudTick;
    if (voice.isRecording) return voice.elapsedMs;
    if (videoRecordingActive) return video.elapsedMs;
    return 0;
  }, [voice.isRecording, voice.elapsedMs, videoRecordingActive, video.elapsedMs, recordHudTick]);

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
      if (sendBlockMessage) {
        setComposerError(sendBlockMessage);
        return;
      }
      const msg = messages.find((m) => m.id === messageId);
      setHighlightEmoji(emoji);
      void sendReaction(messageId, emoji, "group", msg?.serverEnvelopeId, msg?.clientId);
      setTimeout(() => setHighlightEmoji(null), 500);
    },
    [messages, sendReaction, sendBlockMessage],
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
    conversationId: groupId,
    groupId,
    blockedMessage: sendBlockMessage,
    onError: onMediaError,
    onProgress: () => void reloadMessages(),
  });
  const onEndReachedOlder = useCallback(() => {
    if (!hasMore || loadingOlder) return;
    void loadOlder();
  }, [hasMore, loadingOlder, loadOlder]);

  return (
    <View
      testID="group-bottom-inset"
      style={[
        styles.safeArea,
        {
          backgroundColor: colors.background,
          paddingBottom: keyboardVisible ? 0 : insets.bottom,
        },
      ]}
    >
      <GestureDetector gesture={swipeBackGesture}>
        <View style={styles.gestureFill} testID="group-swipe-root">
          <ScreenTopAccent />
          <KeyboardAvoidingView
            // react-native-keyboard-controller@1.22.7 types ref as Ref<typeof View> under RN 0.88.
            ref={keyboardRef as never}
            onLayout={onKeyboardLayout}
            testID="group-keyboard-avoid"
            style={styles.keyboardRoot}
            behavior="padding"
            // Measured distance from the window top to this view (native header + status bar).
            keyboardVerticalOffset={keyboardVerticalOffset}
          >
            <View style={styles.container}>
              <Stack.Screen
                options={{
                  title,
                  headerBackTitle: "Chats",
                  headerStyle: { backgroundColor: colors.surfaceElevated },
                  headerTintColor: colors.text,
                  headerShadowVisible: false,
                  headerRight: () => (
                    <ScalePressable
                      testID="group-info-button"
                      onPress={() =>
                        router.push({
                          pathname: "/GroupInfo" as never,
                          params: { id: groupId, name: title },
                        })
                      }
                    >
                      <ThemedText style={{ color: colors.tint }}>Info</ThemedText>
                    </ScalePressable>
                  ),
                }}
              />

              {Platform.OS !== "web" && videoSessionActive ? (
                <VideoMessage
                  ref={video.videoRef}
                  active={videoSessionActive}
                  elapsedMs={recordElapsedMs}
                />
              ) : null}

              {needsConfirm ? (
                <ScalePressable
                  testID="group-confirm-members"
                  onPress={() => router.push({ pathname: "/group-membership-confirm", params: { id: groupId } })}
                  style={{ padding: 12 }}
                >
                  <ThemedText style={{ color: colors.error, fontWeight: "700" }}>
                    Confirm who is in this group. Unverified members are highlighted before you sign.
                  </ThemedText>
                </ScalePressable>
              ) : null}

              {memberBanner ? (
                <IdentityAlertBanner
                  testID="group-identity-alert-banner"
                  text={memberBanner.text}
                  onReview={() =>
                    router.push({ pathname: "/safety-number", params: { peerUserId: memberBanner.userId } })
                  }
                  onDismiss={() => {
                    void (async () => {
                      for (const uid of memberBanner.others) await contactTrust.acknowledge(uid).catch(() => undefined);
                    })();
                  }}
                />
              ) : null}

              <DisappearingTimerBar conversationId={groupId} isGroup={true} testIDPrefix="group" />

              <FlashList
                ref={listRef}
                testID="group-message-list"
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
                ListEmptyComponent={
                  <ThemedText style={{ opacity: 0.6, textAlign: "center" }}>
                    No messages yet
                  </ThemedText>
                }
                ListHeaderComponent={
                  loadingOlder ? (
                    <ActivityIndicator style={{ marginVertical: 12 }} />
                  ) : null
                }
                renderItem={({ item }) => {
                  const receipt = receiptLabels[item.id];
                  const isSystem = item.sender === "System";
                  if (isSystem) {
                    return (
                      <ThemedText
                        testID={`group-system-${item.id}`}
                        style={{ textAlign: "center", opacity: 0.6 }}
                      >
                        {item.text}
                      </ThemedText>
                    );
                  }
                  return (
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
                      header={
                        !(item.isMine ?? item.sender === "me") &&
                        item.sender !== "me" &&
                        item.sender !== "System" ? (
                          <ThemedText style={styles.senderLabel}>
                            {item.sender}
                          </ThemedText>
                        ) : null
                      }
                      footer={
                        receipt ? (
                          <View>
                            <ScalePressable
                              testID={`group-receipt-${item.id}`}
                              onPress={() =>
                                setExpandedReceiptId((cur) =>
                                  cur === item.id ? null : item.id,
                                )
                              }
                            >
                              <ThemedText
                                style={{
                                  opacity: 0.6,
                                  fontSize: 12,
                                  marginTop: 4,
                                  alignSelf: item.isMine
                                    ? "flex-end"
                                    : "flex-start",
                                }}
                              >
                                {receipt.label}
                              </ThemedText>
                            </ScalePressable>
                            {expandedReceiptId === item.id ? (
                              <ThemedText
                                testID={`group-receipt-info-${item.id}`}
                                style={{
                                  opacity: 0.55,
                                  fontSize: 11,
                                  marginTop: 4,
                                  alignSelf: item.isMine
                                    ? "flex-end"
                                    : "flex-start",
                                }}
                              >
                                {receipt.info}
                              </ThemedText>
                            ) : null}
                          </View>
                        ) : null
                      }
                    />
                  );
                }}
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
                  if (pickerMessageId) {
                    const msg = messages.find((m) => m.id === pickerMessageId);
                    setHighlightEmoji(emoji);
                    void sendReaction(
                      pickerMessageId,
                      emoji,
                      "group",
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
                    {voice.isRecording ? (
                      <RecordingSlideMeter
                        variant="voice"
                        locked={voice.isLocked}
                        elapsedMs={recordElapsedMs}
                        onSlideCancel={() => {
                          void discardVoice();
                        }}
                      />
                    ) : videoRecordingActive ? (
                      <RecordingSlideMeter
                        variant="video"
                        locked={videoLocked}
                        elapsedMs={recordElapsedMs}
                        onSlideCancel={() => {
                          void discardVideoRecording();
                        }}
                      />
                    ) : (
                      <>
                        {inputFocused ? (
                          <View pointerEvents="auto" style={styles.neonClip}>
                            <Animated.View style={neonBarStyle} />
                          </View>
                        ) : null}
                        <ComposerDraftInput
                          testID="group-composer-input"
                          draft={draft}
                          onChangeDraft={setDraft}
                          placeholder="Type a message..."
                          placeholderTextColor={colors.textMuted}
                          editable={!recordingLive}
                          maxLength={MAX_MESSAGE_TEXT_CHARS}
                          onFocus={() => setInputFocused(true)}
                          onBlur={() => setInputFocused(false)}
                          style={[styles.input, { color: colors.text }]}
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
                        testID="group-composer-attach"
                      />
                    </View>
                  ) : null}
                  <View style={styles.actionSlot} testID="group-composer-actions">
                    <ComposerActionSlot
                      draft={draft}
                      recordingLive={recordingLive}
                      sendBlockMessage={sendBlockMessage}
                      recordHintSeen={recordHintSeen}
                      onDismissRecordHint={markRecordHintSeen}
                      recordHintTestID="group-record-hint"
                      renderRecordControls={() => (
                        <View testID="group-voice-controls">
                          <HoldRecordControls
                            ref={holdRecordControlsRef}
                            onSwitchMode={toggleRecordMode}
                            mode={composerMode}
                            recording={
                              composerMode === "voice"
                                ? voice.isRecording
                                : videoRecordingActive
                            }
                            locked={
                              composerMode === "voice"
                                ? voice.isLocked
                                : videoLocked
                            }
                            dragY={dragY}
                            elapsedMs={recordElapsedMs}
                            maxDurationMs={
                              composerMode === "video"
                                ? VIDEO_RECORD_MAX_MS
                                : VOICE_RECORD_MAX_MS
                            }
                            hideFloatingTimer={
                              voice.isRecording || videoRecordingActive
                            }
                            panHandlers={recordPanResponder.panHandlers}
                            onSendLocked={() => {
                              if (composerMode === "voice") {
                                void finishAndSendVoice();
                              } else {
                                void finishVideoCapture();
                              }
                            }}
                            slideFabX={slideCancelFabX}
                            accentColor={colors.primary}
                            iconColor={colors.onPrimary}
                          />
                        </View>
                      )}
                      renderSendButton={() => (
                        <View testID="group-composer-send">
                          <ComposerSendButton
                            onPress={sendTextMessage}
                            color={colors.primary}
                            iconColor={colors.onPrimary}
                            disabled={!!sendBlockMessage}
                            disabledReason={sendBlockMessage ?? undefined}
                            testID="group-composer-send-button"
                          />
                        </View>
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
                  testIDPrefix="group-attach"
                />
                <BleMediaSpeedupModal
                  visible={bleSpeedup.visible}
                  peerLabel={bleSpeedup.peerLabel}
                  pairing={bleSpeedup.pairing}
                  onPairAndUpgrade={() => void bleSpeedup.onPairAndUpgrade()}
                  onContinueBle={bleSpeedup.onContinueBle}
                />
              </View>
            </View>
          </KeyboardAvoidingView>
        </View>
      </GestureDetector>
    </View>
  );
}

const styles = StyleSheet.create({
  safeArea: { flex: 1 },
  keyboardRoot: { flex: 1 },
  container: { flex: 1 },
  messageList: { padding: 16, gap: 12 },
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
  gestureFill: { flex: 1 },
  senderLabel: {
    fontWeight: "700",
    marginBottom: 4,
    opacity: 0.8,
    fontSize: 12,
  },
});
