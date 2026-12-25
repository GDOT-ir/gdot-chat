import React, { useMemo } from "react";
import { StyleSheet, View } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated, {
  runOnJS,
  useAnimatedStyle,
  type SharedValue,
} from "react-native-reanimated";
import Svg, { Rect } from "react-native-svg";

import {
  BAR_GAP,
  BAR_WIDTH,
  MAX_BAR_HEIGHT,
  VOICE_WAVEFORM_TOTAL_WIDTH,
  buildWaveform,
} from "@/components/voice-waveform";

type VoiceWaveformSkiaProps = {
  seed: string;
  progressSV: SharedValue<number>;
  playedColor: string;
  unplayedColor: string;
  onSeek?: (progress: number) => void;
};

type BarLayout = { x: number; y: number; h: number };

function computeBarLayouts(heights: number[]): BarLayout[] {
  const out: BarLayout[] = [];
  let x = 0;
  for (let i = 0; i < heights.length; i += 1) {
    const bh = heights[i]! * MAX_BAR_HEIGHT;
    out.push({ x, y: (MAX_BAR_HEIGHT - bh) / 2, h: bh });
    x += BAR_WIDTH + BAR_GAP;
  }
  return out;
}

const BAR_RADIUS = BAR_WIDTH / 2;

/**
 * Native voice waveform rendered with react-native-svg + Reanimated clip (PERF-24).
 * Replaces @shopify/react-native-skia (~14.3 MB librnskia.so on arm64) while keeping
 * identical bar geometry, tap-to-seek behavior, and UI-thread progress updates with
 * zero React re-renders during playback.
 */
export function VoiceWaveformSkia({
  seed,
  progressSV,
  playedColor,
  unplayedColor,
  onSeek,
}: VoiceWaveformSkiaProps) {
  const heights = useMemo(() => buildWaveform(seed), [seed]);
  const layouts = useMemo(() => computeBarLayouts(heights), [heights]);

  const unplayedBars = useMemo(
    () =>
      layouts.map((layout, i) => (
        <Rect
          key={`u-${i}`}
          x={layout.x}
          y={layout.y}
          width={BAR_WIDTH}
          height={layout.h}
          rx={BAR_RADIUS}
          ry={BAR_RADIUS}
          fill={unplayedColor}
        />
      )),
    [layouts, unplayedColor],
  );

  const playedBars = useMemo(
    () =>
      layouts.map((layout, i) => (
        <Rect
          key={`p-${i}`}
          x={layout.x}
          y={layout.y}
          width={BAR_WIDTH}
          height={layout.h}
          rx={BAR_RADIUS}
          ry={BAR_RADIUS}
          fill={playedColor}
        />
      )),
    [layouts, playedColor],
  );

  const playedClipStyle = useAnimatedStyle(() => {
    const w = progressSV.value * VOICE_WAVEFORM_TOTAL_WIDTH;
    return {
      width: Math.max(0, Math.min(VOICE_WAVEFORM_TOTAL_WIDTH, w)),
    };
  });

  const tap = useMemo(
    () =>
      Gesture.Tap().onEnd((e) => {
        if (!onSeek) return;
        const p = Math.min(
          1,
          Math.max(0, e.x / VOICE_WAVEFORM_TOTAL_WIDTH),
        );
        runOnJS(onSeek)(p);
      }),
    [onSeek],
  );

  return (
    <GestureDetector gesture={tap}>
      <View style={styles.wrap} collapsable={false}>
        <View
          testID="voice-waveform-canvas"
          style={styles.canvas}
          collapsable={false}
        >
          <Svg
            testID="voice-waveform-unplayed"
            width={VOICE_WAVEFORM_TOTAL_WIDTH}
            height={MAX_BAR_HEIGHT}
          >
            {unplayedBars}
          </Svg>
          <Animated.View
            testID="voice-waveform-played-clip"
            collapsable={false}
            pointerEvents="none"
            style={[styles.playedClip, playedClipStyle]}
          >
            <Svg
              testID="voice-waveform-played"
              width={VOICE_WAVEFORM_TOTAL_WIDTH}
              height={MAX_BAR_HEIGHT}
            >
              {playedBars}
            </Svg>
          </Animated.View>
        </View>
      </View>
    </GestureDetector>
  );
}

const styles = StyleSheet.create({
  wrap: {
    height: MAX_BAR_HEIGHT,
    flex: 1,
    minWidth: VOICE_WAVEFORM_TOTAL_WIDTH,
  },
  canvas: {
    width: VOICE_WAVEFORM_TOTAL_WIDTH,
    height: MAX_BAR_HEIGHT,
    alignSelf: "center",
    position: "relative",
  },
  playedClip: {
    position: "absolute",
    left: 0,
    top: 0,
    height: MAX_BAR_HEIGHT,
    overflow: "hidden",
  },
});
