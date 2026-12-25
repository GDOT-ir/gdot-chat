import fs from "node:fs";
import path from "node:path";
import React from "react";
import { render } from "@testing-library/react-native";

let mockCapturedTapEnd: ((e: { x: number }) => void) | null = null;

jest.mock("react-native-gesture-handler", () => {
  const ReactLocal = require("react");
  const { View: RNView } = require("react-native");
  return {
    GestureDetector: ({ children }: { children: React.ReactNode }) =>
      ReactLocal.createElement(RNView, { testID: "gesture-detector" }, children),
    Gesture: {
      Tap: () => {
        const api = {
          onEnd: (fn: (e: { x: number }) => void) => {
            mockCapturedTapEnd = fn;
            return api;
          },
        };
        return api;
      },
    },
  };
});

jest.mock("react-native-svg", () => {
  const ReactLocal = require("react");
  const { View: RNView } = require("react-native");
  return {
    __esModule: true,
    default: ({ children, ...props }: any) =>
      ReactLocal.createElement(RNView, { ...props, accessibilityRole: "image" }, children),
    Svg: ({ children, ...props }: any) =>
      ReactLocal.createElement(RNView, { ...props, accessibilityRole: "image" }, children),
    Rect: (props: any) =>
      ReactLocal.createElement(RNView, { ...props, testID: "svg-rect-" + props.fill }),
  };
});

const {
  BAR_COUNT,
  BAR_GAP,
  BAR_WIDTH,
  MAX_BAR_HEIGHT,
  VOICE_WAVEFORM_TOTAL_WIDTH,
  buildWaveform,
} = require("@/components/voice-waveform") as typeof import("@/components/voice-waveform");
const { VoiceWaveformSkia } = require("@/components/voice-waveform-skia.native") as typeof import("@/components/voice-waveform-skia.native");

function makeSharedValue(initial: number) {
  return { value: initial } as any;
}

describe("PERF-24 VoiceWaveformSkia (react-native-svg implementation)", () => {
  beforeEach(() => {
    mockCapturedTapEnd = null;
  });

  it("renders identical 44 unplayed and 44 played SVG rounded bars matching buildWaveform(seed)", async () => {
    const seed = "voice-msg-long-3600s-fixture";
    const progressSV = makeSharedValue(0.5);
    const played = "#0088ff";
    const unplayed = "#999999";

    const { getByTestId, getAllByTestId } = await render(
      <VoiceWaveformSkia
        seed={seed}
        progressSV={progressSV}
        playedColor={played}
        unplayedColor={unplayed}
      />,
    );

    const unplayedSvg = getByTestId("voice-waveform-unplayed");
    const playedSvg = getByTestId("voice-waveform-played");
    expect(unplayedSvg.props.width).toBe(VOICE_WAVEFORM_TOTAL_WIDTH);
    expect(unplayedSvg.props.height).toBe(MAX_BAR_HEIGHT);
    expect(playedSvg.props.width).toBe(VOICE_WAVEFORM_TOTAL_WIDTH);
    expect(playedSvg.props.height).toBe(MAX_BAR_HEIGHT);

    const unplayedRects = getAllByTestId("svg-rect-" + unplayed);
    const playedRects = getAllByTestId("svg-rect-" + played);
    expect(unplayedRects).toHaveLength(BAR_COUNT);
    expect(playedRects).toHaveLength(BAR_COUNT);

    const expected = buildWaveform(seed);
    expected.forEach((h, i) => {
      const bh = h * MAX_BAR_HEIGHT;
      const expectedX = i * (BAR_WIDTH + BAR_GAP);
      const expectedY = (MAX_BAR_HEIGHT - bh) / 2;
      for (const rect of [unplayedRects[i]!, playedRects[i]!]) {
        expect(rect.props.x).toBeCloseTo(expectedX, 6);
        expect(rect.props.y).toBeCloseTo(expectedY, 6);
        expect(rect.props.width).toBe(BAR_WIDTH);
        expect(rect.props.height).toBeCloseTo(bh, 6);
        expect(rect.props.rx).toBe(BAR_WIDTH / 2);
        expect(rect.props.ry).toBe(BAR_WIDTH / 2);
      }
    });
  });

  it("clips the played overlay using SharedValue width clamped to [0, totalWidth]", async () => {
    const sv = makeSharedValue(0.4);
    const { getByTestId, rerender } = await render(
      <VoiceWaveformSkia
        seed="clip-test"
        progressSV={sv}
        playedColor="#111111"
        unplayedColor="#eeeeee"
      />,
    );

    const flatStyle = (el: any) =>
      Object.assign({}, ...(Array.isArray(el.props.style) ? el.props.style : [el.props.style]));

    const clip = getByTestId("voice-waveform-played-clip");
    expect(flatStyle(clip).overflow).toBe("hidden");
    expect(flatStyle(clip).width).toBeCloseTo(0.4 * VOICE_WAVEFORM_TOTAL_WIDTH, 4);

    sv.value = -0.5;
    await rerender(
      <VoiceWaveformSkia
        seed="clip-test"
        progressSV={sv}
        playedColor="#111111"
        unplayedColor="#eeeeee"
      />,
    );
    expect(flatStyle(getByTestId("voice-waveform-played-clip")).width).toBe(0);

    sv.value = 1.8;
    await rerender(
      <VoiceWaveformSkia
        seed="clip-test"
        progressSV={sv}
        playedColor="#111111"
        unplayedColor="#eeeeee"
      />,
    );
    expect(flatStyle(getByTestId("voice-waveform-played-clip")).width).toBe(VOICE_WAVEFORM_TOTAL_WIDTH);
  });

  it("invokes onSeek clamped to [0, 1] on tap gesture", async () => {
    const onSeek = jest.fn();
    await render(
      <VoiceWaveformSkia
        seed="seek-test"
        progressSV={makeSharedValue(0)}
        playedColor="#111111"
        unplayedColor="#eeeeee"
        onSeek={onSeek}
      />,
    );

    expect(mockCapturedTapEnd).not.toBeNull();
    mockCapturedTapEnd!({ x: VOICE_WAVEFORM_TOTAL_WIDTH * 0.25 });
    mockCapturedTapEnd!({ x: -50 });
    mockCapturedTapEnd!({ x: VOICE_WAVEFORM_TOTAL_WIDTH + 99 });

    expect(onSeek).toHaveBeenNthCalledWith(1, expect.closeTo(0.25, 5));
    expect(onSeek).toHaveBeenNthCalledWith(2, 0);
    expect(onSeek).toHaveBeenNthCalledWith(3, 1);
  });

  it("keeps bar count constant (44) and removes @shopify/react-native-skia completely", () => {
    const repoRoot = process.cwd();
    const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));
    expect(pkg.dependencies?.["@shopify/react-native-skia"]).toBeUndefined();
    expect(pkg.devDependencies?.["@shopify/react-native-skia"]).toBeUndefined();
    expect(pkg.dependencies?.["expo-dev-client"]).toBeUndefined();
    expect(pkg.devDependencies?.["expo-dev-client"]).toBeDefined();

    const nativeSrc = fs.readFileSync(
      path.join(repoRoot, "components/voice-waveform-skia.native.tsx"),
      "utf8",
    );
    expect(nativeSrc).not.toMatch(/from\s+["']@shopify\/react-native-skia["']/);
    expect(nativeSrc).toMatch(/from\s+["']react-native-svg["']/);
  });
});
