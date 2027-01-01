import React from "react";
import { act, fireEvent, render } from "@testing-library/react-native";

jest.unmock("@/components/video-message-bubble");

type Handle = {
  play: jest.Mock;
  pause: jest.Mock;
  seekTo: jest.Mock;
  getStatus: jest.Mock;
};
type NativeProps = {
  attachmentId: string;
  onError?: (message: string) => void;
  onEnd?: () => void;
};

const mockNative: { handles: Handle[]; props: NativeProps[]; mounts: number } = {
  handles: [],
  props: [],
  mounts: 0,
};

jest.mock("gdot-encrypted-media", () => {
  const ReactLocal = require("react");
  const { View: RNView } = require("react-native");
  return {
    registerSession: jest.fn(),
    unregisterSession: jest.fn(),
    clearAll: jest.fn(),
    sessionCount: () => 0,
    createEncryptedAudioPlayer: () => ({}),
    EncryptedVideo: ReactLocal.forwardRef(function EncryptedVideoMock(
      props: NativeProps,
      ref: React.Ref<unknown>,
    ) {
      const handle = ReactLocal.useRef(null);
      if (handle.current === null) {
        handle.current = {
          play: jest.fn(async () => undefined),
          pause: jest.fn(async () => undefined),
          seekTo: jest.fn(async () => undefined),
          getStatus: jest.fn(async () => ({ currentTime: 0, duration: 0, playing: false })),
        };
      }
      ReactLocal.useEffect(() => {
        mockNative.mounts += 1;
        mockNative.handles.push(handle.current);
        return undefined;
      }, []);
      mockNative.props.push(props);
      ReactLocal.useImperativeHandle(ref, () => handle.current);
      return ReactLocal.createElement(RNView, { testID: `encrypted-video-${props.attachmentId}` });
    }),
  };
});

// The legacy plain bubble subscribes to player events; the player itself is a stub here.
jest.mock("expo", () => ({
  ...jest.requireActual("expo"),
  useEventListener: jest.fn(),
}));

jest.mock("@/components/circular-progress-ring", () => {
  const ReactLocal = require("react");
  return {
    CircularProgressRing: (props: Record<string, unknown>) =>
      ReactLocal.createElement("Ring", { testID: "progress-ring", ...props }),
  };
});
jest.mock("@/stores/theme-store", () => ({
  useColors: () => ({
    primary: "#00f",
    onPrimary: "#fff",
    tint: "#0af",
    text: "#000",
    textMuted: "#888",
    textSecondary: "#666",
    surfaceBorder: "#ccc",
    surfaceElevated: "#eee",
    background: "#fff",
  }),
  useThemeStore: (sel: (s: { mode: string }) => unknown) =>
    typeof sel === "function" ? sel({ mode: "light" }) : { mode: "light" },
}));

const {
  VideoMessageBubble,
} = require("@/components/video-message-bubble") as typeof import("@/components/video-message-bubble");

let seq = 0;
const newId = () => `att-video-${Date.now().toString(36)}-${++seq}`;

async function mountBubble(over: Partial<React.ComponentProps<typeof VideoMessageBubble>> = {}) {
  const id = newId();
  const onActivate = jest.fn();
  const onDeactivate = jest.fn();
  const utils = await render(
    <VideoMessageBubble
      encrypted
      attachmentId={id}
      isMine={false}
      isActive
      onActivate={onActivate}
      onDeactivate={onDeactivate}
      {...over}
    />,
  );
  return { id, onActivate, onDeactivate, ...utils };
}

function latestProps(): NativeProps {
  return mockNative.props[mockNative.props.length - 1]!;
}

function latestHandle(): Handle {
  return mockNative.handles[mockNative.handles.length - 1]!;
}

function hasNonePointerEventsAncestor(node: { parent: unknown }): boolean {
  let cur = node.parent as { props?: { pointerEvents?: string }; parent: unknown } | null;
  while (cur) {
    if (cur.props?.pointerEvents === "none") return true;
    cur = cur.parent as typeof cur;
  }
  return false;
}

describe("EncryptedVideoBubble (received/sent encrypted video)", () => {
  beforeEach(() => {
    mockNative.handles = [];
    mockNative.props = [];
    mockNative.mounts = 0;
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it("tapping the circle plays (grows) and tapping again pauses", async () => {
    const { getByLabelText, onActivate, onDeactivate } = await mountBubble();
    await fireEvent.press(getByLabelText("Play video message"));
    expect(onActivate).toHaveBeenCalledTimes(1);
    expect(latestHandle().play).toHaveBeenCalledTimes(1);
    expect(getByLabelText("Pause video message")).toBeTruthy();

    await fireEvent.press(getByLabelText("Pause video message"));
    expect(latestHandle().pause).toHaveBeenCalled();
    expect(onDeactivate).toHaveBeenCalledTimes(1);
    expect(getByLabelText("Play video message")).toBeTruthy();
  });

  it("a native pause/seek rejected after the native view is gone does not become an unhandled rejection", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const { getByLabelText, rerender, id, unmount } = await mountBubble();
      await fireEvent.press(getByLabelText("Play video message"));
      const gone = () =>
        Promise.reject(
          new Error(
            "Call to function 'EncryptedVideoView.pause' has been rejected. Unable to find the expo.modules.gdotencryptedmedia.EncryptedVideoView view with tag 966",
          ),
        );
      latestHandle().pause.mockImplementation(gone);
      latestHandle().seekTo.mockImplementation(gone);
      // Tapping again pauses.
      await fireEvent.press(getByLabelText("Pause video message"));
      // Another bubble becomes active, so this one resets its player.
      await rerender(
        <VideoMessageBubble
          encrypted
          attachmentId={id}
          isMine={false}
          isActive={false}
          onActivate={() => undefined}
          onDeactivate={() => undefined}
        />,
      );
      await unmount();
      await act(async () => {
        jest.runOnlyPendingTimers();
        await Promise.resolve();
      });
      expect(latestHandle().pause).toHaveBeenCalled();
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("the native video view is never a touch target (root cause: taps never reached the Pressable)", async () => {
    const { getByTestId, id } = await mountBubble();
    expect(hasNonePointerEventsAncestor(getByTestId(`encrypted-video-${id}`))).toBe(true);
  });

  it("surfaces a native playback error: logged, bubble reset, message shown, deactivated", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    const { getByLabelText, getByTestId, queryByTestId, onDeactivate } = await mountBubble();
    expect(queryByTestId("video-bubble-error")).toBeNull();

    await fireEvent.press(getByLabelText("Play video message"));
    expect(getByLabelText("Pause video message")).toBeTruthy();

    await act(() => latestProps().onError?.("no playback session for abc"));

    expect(warn).toHaveBeenCalledWith("[video-message] playback error:", "no playback session for abc");
    expect(getByTestId("video-bubble-error")).toBeTruthy();
    expect(getByLabelText("Video message could not be played. Tap to retry")).toBeTruthy();
    expect(onDeactivate).toHaveBeenCalled();
  });

  it("an error with an empty message is still shown", async () => {
    jest.spyOn(console, "warn").mockImplementation(() => undefined);
    const { getByTestId } = await mountBubble();
    await act(() => latestProps().onError?.(""));
    expect(getByTestId("video-bubble-error")).toBeTruthy();
  });

  it("tap after an error re-creates the native player and then plays", async () => {
    jest.spyOn(console, "warn").mockImplementation(() => undefined);
    const { getByLabelText, queryByTestId, onActivate } = await mountBubble();
    await act(() => latestProps().onError?.("boom"));
    const mountsBefore = mockNative.mounts;

    await fireEvent.press(getByLabelText("Video message could not be played. Tap to retry"));
    expect(queryByTestId("video-bubble-error")).toBeNull();
    expect(mockNative.mounts).toBe(mountsBefore + 1); // fresh native view
    expect(onActivate).not.toHaveBeenCalled(); // not before the new player exists

    await act(() => {
      jest.advanceTimersByTime(200);
    });
    expect(onActivate).toHaveBeenCalledTimes(1);
    expect(latestHandle().play).toHaveBeenCalledTimes(1);
    expect(getByLabelText("Pause video message")).toBeTruthy();
  });

  it("an error cancels a pending retry-play", async () => {
    jest.spyOn(console, "warn").mockImplementation(() => undefined);
    const { getByLabelText, onActivate } = await mountBubble();
    await act(() => latestProps().onError?.("first"));
    await fireEvent.press(getByLabelText("Video message could not be played. Tap to retry"));
    await act(() => latestProps().onError?.("second"));
    await act(() => {
      jest.advanceTimersByTime(500);
    });
    expect(onActivate).not.toHaveBeenCalled();
    expect(getByLabelText("Video message could not be played. Tap to retry")).toBeTruthy();
  });

  it("progress ring follows the player while playing (native view sends no progress events)", async () => {
    const { getByLabelText, queryByTestId, getByTestId } = await mountBubble({ durationMs: 4000 });
    expect(queryByTestId("progress-ring")).toBeNull();
    await fireEvent.press(getByLabelText("Play video message"));
    latestHandle().getStatus.mockResolvedValue({ currentTime: 1, duration: 4, playing: true });

    await act(async () => {
      jest.advanceTimersByTime(150);
    });
    expect((getByTestId("progress-ring").props as { progress: number }).progress).toBeCloseTo(0.25, 2);
  });

  it("end of playback resets the bubble", async () => {
    const { getByLabelText, onDeactivate } = await mountBubble();
    await fireEvent.press(getByLabelText("Play video message"));
    await act(() => latestProps().onEnd?.());
    expect(getByLabelText("Play video message")).toBeTruthy();
    expect(onDeactivate).toHaveBeenCalled();
  });

  it("plain (legacy) video bubble keeps its player view out of touch targeting too", async () => {
    const { container } = await render(
      <VideoMessageBubble
        uri={`file:///fixture/${newId()}.mp4`}
        isMine
        isActive={false}
        onActivate={() => undefined}
        onDeactivate={() => undefined}
      />,
    );
    const view = container.queryAll((i) => i.props?.contentFit === "cover")[0];
    expect(view).toBeTruthy();
    expect(hasNonePointerEventsAncestor(view as unknown as { parent: unknown })).toBe(true);
  });
});
