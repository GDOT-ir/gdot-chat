import { useFocusEffect } from "expo-router";
import * as Haptics from "expo-haptics";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from "react";
import { PanResponder, type PanResponderInstance } from "react-native";
import { useSharedValue, withSpring } from "react-native-reanimated";

import {
  LOCK_DRAG_PX,
  type HoldRecordControlsHandle,
} from "@/components/hold-record-controls";
import { useVideoRecorder } from "@/hooks/use-video-recorder";
import { useVoiceRecorder } from "@/hooks/use-voice-recorder";
import { VIDEO_RECORD_MAX_MS, VOICE_RECORD_MAX_MS } from "@/lib/config";
import { useInputStore, type RecordMode } from "@/stores/input-store";
import { useRecordingStore } from "@/stores/recording-store";
import {
  EMPTY_PAN_HANDLERS,
  FAB_CANCEL_DRAG_PX,
  HOLD_MS,
  TAP_MAX_MS,
  type MediaCaptureResult,
  type PanCallbacks,
  type RoomVideoOverlayHandle,
} from "./types";

import { t } from "@/lib/i18n";
type Params = {
  mode: "direct" | "group";
  conversationId: string;
  composerMode: RecordMode;
  toggleRecordMode: () => void;
  discardVoiceOnBlur: boolean;
  onRecordingLiveChange?: (live: boolean) => void;
  videoOverlayRef?: RefObject<RoomVideoOverlayHandle | null>;
  onError: (message: string) => void;
  onSendVoiceMedia: RefObject<(result: MediaCaptureResult) => Promise<void>>;
  onSendVideoMedia: RefObject<(result: MediaCaptureResult) => Promise<void>>;
};

/**
 * Encapsulates voice/video hold-to-record state, 200ms HUD ticks, drag-to-lock,
 * slide-to-cancel PanResponder, focus/blur cleanup, and RoomVideoOverlay imperative sync.
 */
export function useComposerRecording({
  mode,
  conversationId,
  composerMode,
  toggleRecordMode,
  discardVoiceOnBlur,
  onRecordingLiveChange,
  videoOverlayRef,
  onError,
  onSendVoiceMedia,
  onSendVideoMedia,
}: Params) {
  const [dragY, setDragY] = useState(0);
  const [recordElapsedMs, setRecordElapsedMs] = useState(0);
  const [panHandlers, setPanHandlers] = useState<PanResponderInstance["panHandlers"]>(
    EMPTY_PAN_HANDLERS,
  );

  const holdRecordControlsRef = useRef<HoldRecordControlsHandle>(null);
  const pressDownAt = useRef(0);
  const holdTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const holdArmedRef = useRef(false);
  const recordingLiveRef = useRef(false);
  const voiceRecordingLiveRef = useRef(false);
  const voiceLockedRef = useRef(false);
  const videoLockedRef = useRef(false);
  const composerModeRef = useRef<RecordMode>(composerMode);

  const voice = useVoiceRecorder({
    conversationId: conversationId || (mode === "group" ? t("disappearing.group") : t("disappearing.chat")),
    maxDurationMs: VOICE_RECORD_MAX_MS,
    onMaxDuration: (r) => {
      void onSendVoiceMedia.current(r);
    },
    onError,
  });
  const voiceRef = useRef(voice);

  const video = useVideoRecorder({
    conversationId: conversationId || (mode === "group" ? t("disappearing.group") : t("disappearing.chat")),
    maxDurationMs: VIDEO_RECORD_MAX_MS,
    onMaxDuration: (r) => {
      void onSendVideoMedia.current(r);
    },
    onError,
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

  const voiceRecordingActive = voice.isRecording;
  const voiceLocked = voice.isLocked;
  const videoRecordingActive = video.isRecording;
  const videoLocked = video.isLocked;
  const videoSessionActive = video.sessionActive;
  const recordingLive = voiceRecordingActive || videoRecordingActive;

  useEffect(() => {
    onRecordingLiveChange?.(recordingLive);
  }, [onRecordingLiveChange, recordingLive]);

  const activeElapsedMs = recordingLive ? recordElapsedMs : 0;

  useEffect(() => {
    if (!recordingLive) return;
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
    videoOverlayRef?.current?.setState(videoSessionActive, activeElapsedMs);
  }, [activeElapsedMs, videoOverlayRef, videoSessionActive]);

  useEffect(() => {
    const overlay = videoOverlayRef?.current;
    return () => {
      overlay?.setState(false, 0);
    };
  }, [videoOverlayRef]);

  const slideCancelFabX = useSharedValue(0);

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

  const finishVoiceCapture = useCallback(async () => {
    voiceRecordingLiveRef.current = false;
    recordingLiveRef.current = false;
    holdArmedRef.current = false;
    const result = await voiceRef.current.finish();
    holdRecordControlsRef.current?.resetLayout();
    setDragY(0);
    if (result) await onSendVoiceMedia.current(result);
    else resetComposerAfterSend();
  }, [onSendVoiceMedia, resetComposerAfterSend]);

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
    if (result) await onSendVideoMedia.current(result);
    else resetComposerAfterSend();
  }, [onSendVideoMedia, resetComposerAfterSend]);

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
        onError(t("composer.recordingFailed"));
      }
    }, HOLD_MS);
  }, [
    clearHoldTimer,
    mode,
    onError,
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

  const handleSendLocked = useCallback(() => {
    if (composerModeRef.current === "voice") {
      void finishVoiceCapture();
    } else {
      void finishVideoCapture();
    }
  }, [finishVideoCapture, finishVoiceCapture]);

  return {
    dragY,
    recordElapsedMs: activeElapsedMs,
    panHandlers,
    holdRecordControlsRef,
    slideCancelFabX,
    voiceRecordingActive,
    voiceLocked,
    videoRecordingActive,
    videoLocked,
    recordingLive,
    showVoiceRecordingMeter: voiceRecordingActive,
    showVideoRecordingMeter: videoRecordingActive && !voiceRecordingActive,
    resetComposerAfterSend,
    onVoiceSlideCancel,
    onVideoSlideCancel,
    handleSendLocked,
  };
}
