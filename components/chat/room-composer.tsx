import { useFocusEffect } from "@react-navigation/native";
import * as Haptics from "expo-haptics";
import React, {
  forwardRef,
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from "react";
import {
  LayoutChangeEvent,
  PanResponder,
  Platform,
  StyleSheet,
  View,
  type PanResponderInstance,
} from "react-native";
import Animated, {
  cancelAnimation,
  Easing,
  interpolate,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  withTiming,
} from "react-native-reanimated";

import { AttachmentButton } from "@/components/composer/attachment-button";
import { AttachmentMenu } from "@/components/composer/attachment-menu";
import { ComposerActionSlot } from "@/components/composer/composer-action-slot";
import { ComposerDraftInput } from "@/components/composer/composer-draft-input";
import { ComposerSendButton } from "@/components/composer/composer-send-button";
import { ErrorHandlerButton } from "@/components/error-handler-button";
import {
  HoldRecordControls,
  LOCK_DRAG_PX,
  type HoldRecordControlsHandle,
} from "@/components/hold-record-controls";
import { SendBlockedBanner } from "@/components/identity/send-blocked-banner";
import { BleMediaSpeedupModal } from "@/components/mesh/ble-media-speedup-modal";
import { MeshOfflineBanner } from "@/components/mesh/mesh-offline-banner";
import { RecordingSlideMeter } from "@/components/recording-slide-meter";
import { TextInput } from "@/components/ui/activity-text-input";
import { VideoMessage, type VideoMessageHandle } from "@/components/video-message";
import { useAttachmentSender } from "@/hooks/use-attachment-sender";
import type { ComposerDraftHandle } from "@/hooks/use-composer-draft";
import { useMeshBleSpeedup } from "@/hooks/use-mesh-ble-speedup";
import { useVideoRecorder } from "@/hooks/use-video-recorder";
import { useVoiceRecorder } from "@/hooks/use-voice-recorder";
import { VIDEO_RECORD_MAX_MS, VOICE_RECORD_MAX_MS } from "@/lib/config";
import {
  assertMessageTextWithinLimit,
  MAX_MESSAGE_TEXT_CHARS,
  MESSAGE_TOO_LONG_ERROR,
} from "@/lib/protocol/message-limits";
import { useAppServices } from "@/lib/services/app-services-context";
import { isSendNotQueued } from "@/lib/session/send-errors";
import { useInputStore, type RecordMode } from "@/stores/input-store";
import { useRecordingStore } from "@/stores/recording-store";
import { useColors } from "@/stores/theme-store";

const HOLD_MS = 320;
const TAP_MAX_MS = 260;
/** Swipe FAB left by this distance (px) then release to cancel recording. */
const FAB_CANCEL_DRAG_PX = 100;
const EMPTY_PAN_HANDLERS: PanResponderInstance["panHandlers"] = PanResponder.create({}).panHandlers;

export type RoomVideoOverlayHandle = {
  attachRef: (target: RefObject<VideoMessageHandle | null>) => void;
  setState: (active: boolean, elapsedMs: number) => void;
};

/**
 * Full-room overlay wrapper for the circular VideoMessage camera preview. Controlled imperatively
 * by RoomComposer so 200ms recording timer ticks never re-render ChatRoom, GroupRoom, or FlashList.
 */
export const RoomVideoOverlay = memo(
  forwardRef<RoomVideoOverlayHandle>(function RoomVideoOverlay(_props, ref) {
    const [state, setState] = useState<{ active: boolean; elapsedMs: number }>({
      active: false,
      elapsedMs: 0,
    });
    const targetRef = useRef<RefObject<VideoMessageHandle | null> | null>(null);

    const bindVideoMessage = useCallback((node: VideoMessageHandle | null) => {
      if (targetRef.current) {
        targetRef.current.current = node;
      }
    }, []);

    useImperativeHandle(
      ref,
      () => ({
        attachRef(target) {
          targetRef.current = target;
        },
        setState(active, elapsedMs) {
          setState((prev) =>
            prev.active === active && prev.elapsedMs === elapsedMs
              ? prev
              : { active, elapsedMs },
          );
        },
      }),
      [],
    );

    if (Platform.OS === "web" || !state.active) return null;
    return (
      <VideoMessage
        ref={bindVideoMessage}
        active={state.active}
        elapsedMs={state.elapsedMs}
      />
    );
  }),
);

export type RoomComposerTestIDs = {
  input: string;
  attach: string;
  attachPrefix: string;
  recordHint: string;
  sendButton: string;
  sendWrapper?: string;
  actionsWrapper?: string;
  voiceControlsWrapper?: string;
};

export type RoomComposerHandle = {
  setError: (message: string | null) => void;
};

export type RoomComposerProps = {
  mode: "direct" | "group";
  conversationId: string;
  draft: ComposerDraftHandle;
  getDraft: () => string;
  setDraft: (text: string) => void;
  clearDraft: () => void;
  sendBlockMessage: string | null;
  composerBlocked: Parameters<typeof SendBlockedBanner>[0]["block"];
  onReloadMessages: () => Promise<void> | void;
  onRecordingLiveChange?: (live: boolean) => void;
  videoOverlayRef?: RefObject<RoomVideoOverlayHandle | null>;
  autoFocusOnMount?: boolean;
  discardVoiceOnBlur?: boolean;
  testIDs: RoomComposerTestIDs;
};

type PanCallbacks = {
  onStart: () => boolean;
  onMoveShouldSet: () => boolean;
  onGrant: () => void;
  onMove: (_: unknown, g: { dx: number; dy: number }) => void;
  onEnd: () => void;
};

/**
 * Self-contained chat composer and voice/video hold-to-record subtree shared by ChatRoom and
 * GroupRoom. Isolates high-frequency recording ticks, drag gestures, focus animations, attachment
 * menus, and BLE speedup modal state so typing, recording, and errors never re-render the message
 * list or room header.
 */
export const RoomComposer = memo(
  forwardRef<RoomComposerHandle, RoomComposerProps>(function RoomComposer(
    {
      mode,
      conversationId,
      draft,
      getDraft,
      setDraft,
      clearDraft,
      sendBlockMessage,
      composerBlocked,
      onReloadMessages,
      onRecordingLiveChange,
      videoOverlayRef,
      autoFocusOnMount = false,
      discardVoiceOnBlur = false,
      testIDs,
    },
    ref,
  ) {
    const { syncService, groupStore, hardwareKeys } = useAppServices();
    const colors = useColors();
    const [composerError, setComposerError] = useState<string | null>(null);
    const [dragY, setDragY] = useState(0);
    const [recordElapsedMs, setRecordElapsedMs] = useState(0);
    const [inputFocused, setInputFocused] = useState(false);
    const [panHandlers, setPanHandlers] = useState<PanResponderInstance["panHandlers"]>(EMPTY_PAN_HANDLERS);

    // GC-15: one record mode for every chat (default video), remembered across restarts.
    const composerMode = useInputStore((state) => state.recordMode);
    const toggleRecordMode = useInputStore((state) => state.toggleRecordMode);
    const recordHintSeen = useInputStore((state) => state.recordHintSeen);
    const markRecordHintSeen = useInputStore((state) => state.markRecordHintSeen);

    const inputRef = useRef<TextInput>(null);
    const holdRecordControlsRef = useRef<HoldRecordControlsHandle>(null);
    const pressDownAt = useRef(0);
    const holdTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const holdArmedRef = useRef(false);
    const recordingLiveRef = useRef(false);
    const voiceRecordingLiveRef = useRef(false);
    const voiceLockedRef = useRef(false);
    const videoLockedRef = useRef(false);
    const composerModeRef = useRef<RecordMode>(composerMode);

    const sendVoiceMediaRef = useRef<
      (result: { uri: string; durationMs: number }) => Promise<void>
    >(async () => undefined);
    const sendVideoMediaRef = useRef<
      (result: { uri: string; durationMs: number }) => Promise<void>
    >(async () => undefined);

    const voice = useVoiceRecorder({
      conversationId: conversationId || (mode === "group" ? "group" : "chat"),
      maxDurationMs: VOICE_RECORD_MAX_MS,
      onMaxDuration: (r) => {
        void sendVoiceMediaRef.current(r);
      },
      onError: (m) => setComposerError(m),
    });
    const voiceRef = useRef(voice);

    const video = useVideoRecorder({
      conversationId: conversationId || (mode === "group" ? "group" : "chat"),
      maxDurationMs: VIDEO_RECORD_MAX_MS,
      onMaxDuration: (r) => {
        void sendVideoMediaRef.current(r);
      },
      onError: (m) => setComposerError(m),
    });
    const videoHookRef = useRef(video);

    useLayoutEffect(() => {
      voiceRef.current = voice;
      videoHookRef.current = video;
      voiceLockedRef.current = voice.isLocked;
      videoLockedRef.current = video.isLocked;
      composerModeRef.current = composerMode;
    }, [composerMode, video, voice]);

    useLayoutEffect(() => {
      videoOverlayRef?.current?.attachRef(video.videoRef);
    }, [video.videoRef, videoOverlayRef]);

    useImperativeHandle(
      ref,
      () => ({
        setError(message) {
          setComposerError(message);
        },
      }),
      [],
    );

    const voiceRecordingActive = voice.isRecording;
    const voiceLocked = voice.isLocked;
    const videoRecordingActive = video.isRecording;
    const videoLocked = video.isLocked;
    const videoSessionActive = video.sessionActive;
    const recordingLive = voiceRecordingActive || videoRecordingActive;

    useEffect(() => {
      onRecordingLiveChange?.(recordingLive);
    }, [onRecordingLiveChange, recordingLive]);

    useEffect(() => {
      if (!recordingLive) {
        setRecordElapsedMs(0);
        return;
      }
      const syncElapsed = () => {
        const ms = voiceRef.current.isRecording
          ? voiceRef.current.elapsedMs
          : videoHookRef.current.isRecording
            ? videoHookRef.current.elapsedMs
            : 0;
        setRecordElapsedMs(ms);
        useRecordingStore.getState().updateRecordingTime(ms);
      };
      syncElapsed();
      const id = setInterval(syncElapsed, 200);
      return () => clearInterval(id);
    }, [recordingLive, voiceRecordingActive, videoRecordingActive]);

    useEffect(() => {
      videoOverlayRef?.current?.setState(videoSessionActive, recordElapsedMs);
    }, [recordElapsedMs, videoOverlayRef, videoSessionActive]);

    useEffect(() => {
      const overlay = videoOverlayRef?.current;
      return () => {
        overlay?.setState(false, 0);
      };
    }, [videoOverlayRef]);

    const slideCancelFabX = useSharedValue(0);
    const shellW = useSharedValue(260);
    const sweep = useSharedValue(0);
    const neonVisible = useSharedValue(0);

    useEffect(() => {
      if (!autoFocusOnMount) return;
      const id = requestAnimationFrame(() => {
        inputRef.current?.focus();
      });
      return () => cancelAnimationFrame(id);
    }, [autoFocusOnMount]);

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
        { duration: mode === "direct" ? 480 : 1600, easing: mode === "direct" ? Easing.out(Easing.cubic) : Easing.linear },
        (finished) => {
          "worklet";
          if (finished || mode === "group") {
            neonVisible.value = withTiming(0, { duration: 200 });
          }
        },
      );
    }, [inputFocused, mode, neonVisible, sweep]);

    const neonBarStyle = useAnimatedStyle(() => {
      if (mode === "group") {
        return {
          position: "absolute" as const,
          left: 0,
          top: 0,
          bottom: 0,
          width: 48,
          transform: [{ translateX: (shellW.value + 48) * sweep.value - 48 }],
          opacity: neonVisible.value,
          backgroundColor: colors.accentGlow ?? colors.tint,
        };
      }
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
    }, [colors.accentGlow, colors.tint, mode, neonVisible, shellW, sweep]);

    const onInputShellLayout = useCallback(
      (e: LayoutChangeEvent) => {
        shellW.set(e.nativeEvent.layout.width);
      },
      [shellW],
    );

    const dismissError = useCallback(() => setComposerError(null), []);
    const onMediaError = useCallback((m: string) => setComposerError(m), []);
    const handleReload = useCallback(() => {
      void onReloadMessages();
    }, [onReloadMessages]);

    const bleSpeedup = useMeshBleSpeedup();
    const attachmentSender = useAttachmentSender({
      conversationId,
      ...(mode === "group" ? { groupId: conversationId } : {}),
      blockedMessage: sendBlockMessage,
      onError: onMediaError,
      onProgress: handleReload,
    });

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
          if (!discardVoiceOnBlur) return;
          clearHoldTimer();
          useRecordingStore.getState().cancelRecording();
          if (voiceRecordingLiveRef.current) {
            voiceRecordingLiveRef.current = false;
            void voiceRef.current.discard();
          }
        };
      }, [clearHoldTimer, discardVoiceOnBlur]),
    );

    useEffect(() => {
      return () => {
        clearHoldTimer();
        useRecordingStore.getState().cancelRecording();
        void videoHookRef.current.discard();
      };
    }, [clearHoldTimer]);

    // Optimistic send: the text box clears and the bubble appears (pending) right away; the send
    // button stays live, so quick consecutive sends queue up in order on the SyncService.
    const sendTextMessage = useCallback(() => {
      const trimmed = getDraft().trim();
      if (!trimmed || (mode === "group" && !conversationId)) return;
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
      const sendPromise =
        mode === "group"
          ? syncService
              .sendGroupOutgoing(conversationId, trimmed)
              .then(() =>
                groupStore.touchPreview(
                  conversationId,
                  trimmed.slice(0, 120),
                  Date.now(),
                ),
              )
          : syncService.sendOutgoing(conversationId, trimmed);
      void sendPromise.catch((e: unknown) => {
        // Nothing was stored (no bubble): give the text back unless something new was typed.
        if (isSendNotQueued(e) && getDraft().length === 0) setDraft(trimmed);
        setComposerError(
          e instanceof Error ? e.message : "Failed to send message.",
        );
      });
    }, [
      clearDraft,
      conversationId,
      getDraft,
      groupStore,
      mode,
      resetComposerAfterSend,
      sendBlockMessage,
      setDraft,
      syncService,
    ]);

    const sendVoiceMedia = useCallback(
      async (result: { uri: string; durationMs: number }) => {
        if (mode === "group" && !conversationId) return;
        try {
          if (sendBlockMessage) {
            setComposerError(sendBlockMessage);
            return;
          }
          // The bubble shows up from the local insert (live updates); the composer is free now.
          resetComposerAfterSend();
          void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
          const payload = {
            uri: result.uri,
            kind: "voice" as const,
            mimeType: "audio/mp4",
            durationMs: result.durationMs,
          };
          if (mode === "group") {
            await syncService.sendGroupOutgoingMedia(conversationId, payload);
            clearDraft();
          } else {
            await syncService.sendOutgoingMedia(conversationId, payload);
          }
          void onReloadMessages();
        } catch (e) {
          setComposerError(
            e instanceof Error ? e.message : "Failed to send voice message.",
          );
        }
      },
      [
        clearDraft,
        conversationId,
        mode,
        onReloadMessages,
        resetComposerAfterSend,
        sendBlockMessage,
        syncService,
      ],
    );

    const sendVideoMedia = useCallback(
      async (result: { uri: string; durationMs: number }) => {
        if (mode === "group" && !conversationId) return;
        try {
          if (sendBlockMessage) {
            setComposerError(sendBlockMessage);
            return;
          }
          // The bubble shows up from the local insert (live updates); the composer is free now.
          resetComposerAfterSend();
          void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
          const payload = {
            uri: result.uri,
            kind: "video" as const,
            mimeType: "video/mp4",
            durationMs: result.durationMs,
          };
          if (mode === "group") {
            await syncService.sendGroupOutgoingMedia(conversationId, payload);
          } else {
            await syncService.sendOutgoingMedia(conversationId, payload);
          }
          void onReloadMessages();
        } catch (e) {
          setComposerError(
            e instanceof Error ? e.message : "Failed to send video message.",
          );
        }
      },
      [
        conversationId,
        mode,
        onReloadMessages,
        resetComposerAfterSend,
        sendBlockMessage,
        syncService,
      ],
    );

    useLayoutEffect(() => {
      sendVoiceMediaRef.current = sendVoiceMedia;
      sendVideoMediaRef.current = sendVideoMedia;
    }, [sendVideoMedia, sendVoiceMedia]);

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
      if (mode === "group") {
        resetComposerAfterSend();
      }
    }, [mode, resetComposerAfterSend]);

    const onVideoSlideCancel = useCallback(() => {
      void discardVideoRecording();
    }, [discardVideoRecording]);

    const startVideoRecording = useCallback(async (): Promise<boolean> => {
      const ok = await videoHookRef.current.start();
      if (ok) recordingLiveRef.current = true;
      return ok;
    }, []);

    const lockFromDrag = useCallback((dy: number) => {
      if (dy >= -LOCK_DRAG_PX || !recordingLiveRef.current) return;
      const activeMode = composerModeRef.current;
      if (activeMode === "voice" && !voiceRef.current.isLocked) {
        voiceRef.current.lock();
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
      } else if (activeMode === "video" && !videoHookRef.current.isLocked) {
        videoHookRef.current.lock();
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
      }
    }, []);

    const onComposerPressOut = useCallback(async () => {
      clearHoldTimer();
      const elapsed = Date.now() - pressDownAt.current;
      const activeMode = composerModeRef.current;

      if (
        activeMode === "voice" &&
        (voiceRecordingLiveRef.current || voiceRef.current.isRecording)
      ) {
        if (voiceLockedRef.current || voiceRef.current.isLocked) {
          holdArmedRef.current = false;
          return;
        }
        holdArmedRef.current = false;
        recordingLiveRef.current = false;
        await finishVoiceCapture();
        return;
      }

      if (
        activeMode === "video" &&
        videoSessionActive &&
        videoHookRef.current.isRecording
      ) {
        if (videoLockedRef.current || videoHookRef.current.isLocked) {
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
      finishVideoCapture,
      finishVoiceCapture,
      toggleRecordMode,
      videoSessionActive,
    ]);

    const handlePanStart = useCallback(() => {
      const activeMode = composerModeRef.current;
      return activeMode === "voice" || activeMode === "video";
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
        const activeMode = composerModeRef.current;
        try {
          if (activeMode === "voice") {
            const ok = await startVoiceRecording();
            recordingLiveRef.current = mode === "group" ? ok : true;
          } else if (activeMode === "video") {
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
    }, [
      clearHoldTimer,
      mode,
      slideCancelFabX,
      startVideoRecording,
      startVoiceRecording,
    ]);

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
        const activeMode = composerModeRef.current;
        if (activeMode === "voice") {
          void discardVoiceRecording();
        } else if (activeMode === "video") {
          void discardVideoRecording();
        }
        return;
      }
      void onComposerPressOut();
    }, [
      discardVideoRecording,
      discardVoiceRecording,
      onComposerPressOut,
      slideCancelFabX,
    ]);

    const panCallbacksRef = useRef<PanCallbacks>({
      onStart: handlePanStart,
      onMoveShouldSet: handlePanMoveShouldSet,
      onGrant: handlePanGrant,
      onMove: handlePanMove,
      onEnd: handlePanEnd,
    });

    useLayoutEffect(() => {
      panCallbacksRef.current = {
        onStart: handlePanStart,
        onMoveShouldSet: handlePanMoveShouldSet,
        onGrant: handlePanGrant,
        onMove: handlePanMove,
        onEnd: handlePanEnd,
      };
    }, [
      handlePanEnd,
      handlePanGrant,
      handlePanMove,
      handlePanMoveShouldSet,
      handlePanStart,
    ]);

    // Created inside useEffect so render stays pure and React Compiler / react-hooks/refs pass with no disables.
    useEffect(() => {
      const responder = PanResponder.create({
        onStartShouldSetPanResponder: () => panCallbacksRef.current.onStart(),
        onMoveShouldSetPanResponder: () =>
          panCallbacksRef.current.onMoveShouldSet(),
        onPanResponderGrant: () => panCallbacksRef.current.onGrant(),
        onPanResponderMove: (e, g) => panCallbacksRef.current.onMove(e, g),
        onPanResponderRelease: () => panCallbacksRef.current.onEnd(),
        onPanResponderTerminate: () => panCallbacksRef.current.onEnd(),
      });
      setPanHandlers(responder.panHandlers);
    }, [conversationId]);

    const showVoiceRecordingMeter = voiceRecordingActive;
    const showVideoRecordingMeter =
      videoRecordingActive && !voiceRecordingActive;

    const handleFocus = useCallback(() => setInputFocused(true), []);
    const handleBlur = useCallback(() => setInputFocused(false), []);
    const handleSendLocked = useCallback(() => {
      if (composerModeRef.current === "voice") {
        void finishVoiceCapture();
      } else {
        void finishVideoCapture();
      }
    }, [finishVideoCapture, finishVoiceCapture]);
    const handleAttachmentSelect = useCallback(
      (source: Parameters<typeof attachmentSender.choose>[0]) =>
        bleSpeedup.runOrPrompt(() => attachmentSender.choose(source)),
      [attachmentSender, bleSpeedup],
    );
    const handlePairAndUpgrade = useCallback(() => {
      void bleSpeedup.onPairAndUpgrade();
    }, [bleSpeedup]);

    const renderRecordControls = useCallback(() => {
      const controls = (
        <HoldRecordControls
          ref={holdRecordControlsRef}
          onSwitchMode={toggleRecordMode}
          mode={composerMode}
          recording={
            mode === "group"
              ? composerMode === "voice"
                ? voiceRecordingActive
                : videoRecordingActive
              : recordingLive
          }
          locked={composerMode === "voice" ? voiceLocked : videoLocked}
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
          panHandlers={panHandlers}
          onSendLocked={handleSendLocked}
          slideFabX={slideCancelFabX}
          accentColor={colors.primary}
          iconColor={colors.onPrimary}
        />
      );
      if (testIDs.voiceControlsWrapper) {
        return <View testID={testIDs.voiceControlsWrapper}>{controls}</View>;
      }
      return controls;
    }, [
      colors.onPrimary,
      colors.primary,
      composerMode,
      dragY,
      handleSendLocked,
      mode,
      panHandlers,
      recordElapsedMs,
      recordingLive,
      showVideoRecordingMeter,
      showVoiceRecordingMeter,
      slideCancelFabX,
      testIDs.voiceControlsWrapper,
      toggleRecordMode,
      videoLocked,
      videoRecordingActive,
      voiceLocked,
      voiceRecordingActive,
    ]);

    const renderSendButton = useCallback(() => {
      const button = (
        <ComposerSendButton
          onPress={sendTextMessage}
          color={colors.primary}
          iconColor={colors.onPrimary}
          disabled={!!sendBlockMessage}
          disabledReason={sendBlockMessage ?? undefined}
          testID={testIDs.sendButton}
        />
      );
      if (testIDs.sendWrapper) {
        return <View testID={testIDs.sendWrapper}>{button}</View>;
      }
      return button;
    }, [
      colors.onPrimary,
      colors.primary,
      sendBlockMessage,
      sendTextMessage,
      testIDs.sendButton,
      testIDs.sendWrapper,
    ]);

    return (
      <>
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
                    testID={testIDs.input}
                    style={[
                      styles.input,
                      {
                        color: colors.text,
                      },
                    ]}
                    placeholder="Type a message..."
                    placeholderTextColor={colors.textMuted}
                    draft={draft}
                    editable={!recordingLive}
                    maxLength={MAX_MESSAGE_TEXT_CHARS}
                    onChangeDraft={setDraft}
                    onFocus={handleFocus}
                    onBlur={handleBlur}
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
                  testID={testIDs.attach}
                />
              </View>
            ) : null}
            <View style={styles.actionSlot} testID={testIDs.actionsWrapper}>
              <ComposerActionSlot
                draft={draft}
                recordingLive={recordingLive}
                sendBlockMessage={sendBlockMessage}
                recordHintSeen={recordHintSeen}
                onDismissRecordHint={markRecordHintSeen}
                recordHintTestID={testIDs.recordHint}
                renderRecordControls={renderRecordControls}
                renderSendButton={renderSendButton}
              />
            </View>
          </View>
          <AttachmentMenu
            visible={attachmentSender.menuVisible}
            onSelect={handleAttachmentSelect}
            onClose={attachmentSender.closeMenu}
            testIDPrefix={testIDs.attachPrefix}
          />
          <BleMediaSpeedupModal
            visible={bleSpeedup.visible}
            peerLabel={bleSpeedup.peerLabel}
            pairing={bleSpeedup.pairing}
            onPairAndUpgrade={handlePairAndUpgrade}
            onContinueBle={bleSpeedup.onContinueBle}
          />
        </View>
      </>
    );
  }),
);

const styles = StyleSheet.create({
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
});
