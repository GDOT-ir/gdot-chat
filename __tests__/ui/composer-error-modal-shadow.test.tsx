import React from "react";
import { Platform, StyleSheet, type TextStyle, type ViewStyle } from "react-native";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react-native";

import ChatRoomScreen from "@/app/ChatRoom";
import GroupRoomScreen from "@/app/GroupRoom";
import { ErrorHandlerButton } from "@/components/error-handler-button";
import { resolveThemeColors } from "@/constants/theme";
import { METADATA_STRIP_FAILED_TEXT, MetadataStripError } from "@/lib/media/sanitize";
import { parseColor, withAlpha } from "@/lib/ui/contrast";
import { useThemeStore } from "@/stores/theme-store";

import { mockAppServices, randomId, renderWithServices } from "./helpers";

type Finish = (r: { uri: string; durationMs: number }) => void;
const mockFinish: { voice?: Finish; video?: Finish } = {};

jest.mock("@/hooks/use-voice-recorder", () => {
  const actual = jest.requireActual("@/hooks/use-voice-recorder");
  return {
    ...actual,
    useVoiceRecorder: (o: { onMaxDuration?: Finish }) => {
      mockFinish.voice = o.onMaxDuration;
      return actual.useVoiceRecorder(o);
    },
  };
});
jest.mock("@/hooks/use-video-recorder", () => {
  const actual = jest.requireActual("@/hooks/use-video-recorder");
  return {
    ...actual,
    useVideoRecorder: (o: { onMaxDuration?: Finish }) => {
      mockFinish.video = o.onMaxDuration;
      return actual.useVideoRecorder(o);
    },
  };
});

type HostNode = {
  type: string;
  props: Record<string, unknown> & { testID?: string; style?: unknown };
  children: (HostNode | string)[] | null;
  parent: HostNode | null;
};

type PlatformCase = {
  name: string;
  os: "android" | "ios";
  version: number | string;
  shadows: boolean;
};
type Mode = "light" | "dark";
type Trigger = "failed send" | "rejected media";
type Dismissal = "card tap" | "backdrop tap" | "back button" | "timeout";

const platforms: PlatformCase[] = [
  { name: "Android 24", os: "android", version: 24, shadows: false },
  { name: "Android 27", os: "android", version: 27, shadows: false },
  { name: "Android 28", os: "android", version: 28, shadows: true },
  { name: "Android 35", os: "android", version: 35, shadows: true },
  { name: "iOS", os: "ios", version: "18.0", shadows: true },
];
const modes: Mode[] = ["light", "dark"];
const matrix = modes.flatMap((mode) => platforms.map((platform) => ({ ...platform, mode })));

const BACKDROP = "composer-error-modal-backdrop";
const SHADOW = "composer-error-modal-shadow";
const CARD = "composer-error-modal-card";

const originalPlatform = {
  OS: Object.getOwnPropertyDescriptor(Platform, "OS")!,
  Version: Object.getOwnPropertyDescriptor(Platform, "Version")!,
};
const initialTheme = useThemeStore.getState();
const expoRouter = jest.requireMock("expo-router") as { useLocalSearchParams: jest.Mock };

function configure(platform: PlatformCase, mode: Mode) {
  Object.defineProperties(Platform, {
    OS: { configurable: true, enumerable: true, writable: true, value: platform.os },
    Version: { configurable: true, enumerable: true, writable: true, value: platform.version },
  });
  useThemeStore.setState({ themeId: initialTheme.themeId, mode });
  return resolveThemeColors(initialTheme.themeId, mode);
}

afterEach(async () => {
  await cleanup();
  Object.defineProperties(Platform, originalPlatform);
  useThemeStore.setState({ themeId: initialTheme.themeId, mode: initialTheme.mode });
  mockFinish.voice = undefined;
  mockFinish.video = undefined;
});

function flat(node: HostNode): TextStyle & ViewStyle {
  return (StyleSheet.flatten(node.props.style as never) ?? {}) as TextStyle & ViewStyle;
}

function descendants(node: HostNode): HostNode[] {
  return [
    node,
    ...(node.children ?? []).flatMap((child) => (typeof child === "string" ? [] : descendants(child))),
  ];
}

function elementChildren(node: HostNode): HostNode[] {
  return (node.children ?? []).filter((child): child is HostNode => typeof child !== "string");
}

function get(id: string): HostNode {
  return screen.getByTestId(id) as unknown as HostNode;
}

function modalNode(from: HostNode): HostNode {
  for (let cursor: HostNode | null = from; cursor; cursor = cursor.parent) {
    if (typeof cursor.props.onRequestClose === "function") return cursor;
  }
  throw new Error("Composer error modal not found");
}

function assertAppearance(platform: PlatformCase, mode: Mode, message: string) {
  const colors = resolveThemeColors(useThemeStore.getState().themeId, mode);
  expect(screen.getAllByTestId(BACKDROP)).toHaveLength(1);
  expect(screen.getAllByTestId(SHADOW)).toHaveLength(1);
  expect(screen.getAllByTestId(CARD)).toHaveLength(1);

  const backdrop = get(BACKDROP);
  const wrapper = get(SHADOW);
  const card = get(CARD);
  const modal = modalNode(backdrop);
  expect(modal.props).toEqual(
    expect.objectContaining({ visible: true, transparent: true, statusBarTranslucent: true }),
  );

  const all = descendants(modal);
  const overlays = all.filter(
    (n) => flat(n).backgroundColor === colors.overlay || n.props.accessibilityLabel === "Dismiss error",
  );
  expect(overlays).toEqual([backdrop]);
  expect(flat(backdrop)).toEqual(
    expect.objectContaining({
      position: "absolute",
      top: 0,
      left: 0,
      right: 0,
      bottom: 0,
      backgroundColor: colors.overlay,
    }),
  );

  expect(elementChildren(wrapper)).toEqual([card]);
  expect(card.parent).toBe(wrapper);
  const outer = flat(wrapper) as Record<string, unknown>;
  if (platform.shadows) {
    expect(outer.boxShadow).toEqual([
      {
        offsetX: 0,
        offsetY: 0,
        blurRadius: 16,
        spreadDistance: 0,
        color: withAlpha(colors.shadow, 0.18),
      },
    ]);
    const [shadow] = outer.boxShadow as { color: string }[];
    const parsed = parseColor(shadow!.color);
    expect(parsed.slice(0, 3)).toEqual(parseColor(colors.shadow).slice(0, 3));
    expect(parsed).not.toEqual(parseColor(withAlpha(colors.text, 0.18)));
  } else {
    expect(outer.boxShadow).toBeUndefined();
  }
  expect(outer.borderRadius).toBe(20);
  expect([undefined, "visible"]).toContain(outer.overflow);

  for (let cursor = wrapper.parent; cursor; cursor = cursor.parent) {
    expect(["hidden", "scroll"]).not.toContain(flat(cursor).overflow);
    if (cursor === modal) break;
  }

  for (const node of all) {
    const style = flat(node) as Record<string, unknown>;
    expect(style.elevation ?? 0).toBe(0);
    for (const key of ["shadowColor", "shadowOffset", "shadowOpacity", "shadowRadius"]) {
      expect(style[key]).toBeUndefined();
    }
    if (node !== wrapper) expect(style.boxShadow).toBeUndefined();
    expect(style.backgroundColor).not.toBe(colors.error);
    expect(style.height).not.toBe(4);
    expect(style.borderTopColor).toBeUndefined();
    expect(style.borderTopWidth).toBeUndefined();
  }

  const inside = flat(card) as Record<string, unknown>;
  expect(inside).toEqual(
    expect.objectContaining({
      overflow: "hidden",
      borderRadius: 20,
      borderWidth: 1,
      borderColor: colors.surfaceBorder,
      backgroundColor: colors.surfaceElevated,
    }),
  );
  for (const side of ["Top", "Right", "Bottom", "Left", "Start", "End"]) {
    expect(inside["border" + side + "Width"]).toBeUndefined();
    expect(inside["border" + side + "Color"]).toBeUndefined();
    expect(inside["border" + side + "Style"]).toBeUndefined();
  }
  // Only the content remains inside the card; the former accent strip is gone.
  const cardChildren = elementChildren(card);
  expect(cardChildren).toHaveLength(1);
  expect(cardChildren[0]!.props.accessibilityRole).toBe("alert");
  expect(flat(cardChildren[0]!)).toEqual(
    expect.objectContaining({ paddingHorizontal: 20, paddingVertical: 18 }),
  );
  expect(screen.getByText(message)).toBeTruthy();
  expect(screen.getByText("Tap anywhere to dismiss")).toBeTruthy();
}

function assertDismissed(message: string) {
  for (const id of [BACKDROP, SHADOW, CARD]) {
    expect(screen.queryByTestId(id)).toBeNull();
  }
  expect(screen.queryByText(message)).toBeNull();
}

async function advance(ms: number) {
  await act(async () => {
    jest.advanceTimersByTime(ms);
  });
}

/** Freeze time so asynchronous rendering cannot consume part of the auto-dismiss interval. */
function freezeTime() {
  jest.useFakeTimers();
}

async function dismiss(method: Dismissal, message: string) {
  if (method === "card tap") {
    await fireEvent.press(screen.getByText(message));
  } else if (method === "backdrop tap") {
    await fireEvent.press(screen.getByTestId(BACKDROP));
  } else if (method === "back button") {
    const modal = modalNode(get(BACKDROP));
    await fireEvent(modal as never, "requestClose");
  } else {
    await advance(4499);
    expect(screen.getByTestId(CARD)).toBeTruthy();
    await advance(1);
  }
  expect(screen.queryByTestId(CARD)).toBeNull();
}

describe.each(matrix)("composer error appearance — $mode, $name", (platform) => {
  it("draws a uniform card and a symmetric shadow only where supported", async () => {
    configure(platform, platform.mode);
    const message = randomId("error");
    const onDismiss = jest.fn();
    const view = await render(<ErrorHandlerButton message={null} onDismiss={onDismiss} />);
    expect(screen.queryByTestId(BACKDROP)).toBeNull();

    await view.rerender(<ErrorHandlerButton message={message} onDismiss={onDismiss} />);
    assertAppearance(platform, platform.mode, message);

    await view.rerender(<ErrorHandlerButton message={null} onDismiss={onDismiss} />);
    assertDismissed(message);
    await advance(5000);
    expect(onDismiss).not.toHaveBeenCalled();
  });
});

const rooms = [
  { name: "ChatRoom", Screen: ChatRoomScreen, group: false, prefix: "chat", send: "chat-composer-send" },
  { name: "GroupRoom", Screen: GroupRoomScreen, group: true, prefix: "group", send: "group-composer-send-button" },
];

function fixture(group: boolean) {
  const id = randomId(group ? "gid" : "cid");
  expoRouter.useLocalSearchParams.mockReturnValue({ id, name: randomId("peer") });
  const failure = randomId("send-failed");
  const sendText = jest.fn(async () => {
    throw new Error(failure);
  });
  const sendMedia = jest.fn(async () => {
    throw new MetadataStripError(randomId("metadata"));
  });
  const services = mockAppServices({
    draftStore: {
      get: jest.fn(async () => ""),
      set: jest.fn(async () => undefined),
      clear: jest.fn(async () => undefined),
    } as never,
    messageStore: { listByConversation: jest.fn(async () => []) } as never,
    conversationStore: {
      getById: jest.fn(async () => ({
        id,
        peerUserId: randomId("peer"),
        peerDeviceId: randomId("dev"),
        peerUsername: randomId("user"),
      })),
    } as never,
    attachmentStore: { get: jest.fn(async () => null) } as never,
    syncService: {
      sendOutgoing: sendText,
      sendOutgoingMedia: sendMedia,
      sendGroupOutgoing: sendText,
      sendGroupOutgoingMedia: sendMedia,
      sendReaction: jest.fn(),
      getGroupReceiptAggregate: jest.fn(async () => null),
      markGroupMessagesRead: jest.fn(async () => undefined),
      sendDirectReadReceipts: jest.fn(async () => undefined),
      setReactionAppliedHandler: jest.fn(),
      retryIdentityQuarantine: jest.fn(),
    } as never,
    signalService: {
      getIdentityTrust: jest.fn(async () => ({ keyChanged: false })),
      acceptNewIdentityKey: jest.fn(),
      getSafetyNumber: jest.fn(async () => "12345678901234567890"),
    } as never,
    identityStore: {
      getLocalIdentity: jest.fn(async () => ({ userId: randomId("u"), deviceId: randomId("d") })),
    } as never,
    groupStore: {
      getGroup: jest.fn(async () => ({ id })),
      touchPreview: jest.fn(),
      listMembers: jest.fn(async () => []),
    } as never,
  });
  return { id, failure, sendText, sendMedia, services };
}

describe.each(rooms)("$name composer error modal", (room) => {
  async function open(platform: PlatformCase, mode: Mode) {
    configure(platform, mode);
    const f = fixture(room.group);
    await renderWithServices(<room.Screen />, f.services);
    await waitFor(() => expect(screen.getByTestId(room.prefix + "-composer-input")).toBeTruthy());
    expect(screen.queryByTestId(CARD)).toBeNull();
    return f;
  }

  async function trigger(f: ReturnType<typeof fixture>, kind: Trigger) {
    if (kind === "failed send") {
      const text = randomId("message");
      const input = screen.getByTestId(room.prefix + "-composer-input");
      await fireEvent.changeText(input, text);
      await waitFor(() => expect(screen.getByTestId(room.send)).toBeTruthy());
      freezeTime();
      await fireEvent.press(screen.getByTestId(room.send));
      await waitFor(() => expect(screen.getByText("Failed to send message.")).toBeTruthy());
      expect(f.sendText).toHaveBeenCalledTimes(1);
      expect(f.sendText).toHaveBeenCalledWith(f.id, text);
      return "Failed to send message.";
    }
    const media = room.group ? "voice" : "video";
    const uri = "file:///recordings/" + randomId(media);
    freezeTime();
    await act(async () => {
      mockFinish[media]!({ uri, durationMs: 1200 + Math.floor(Math.random() * 1000) });
    });
    await waitFor(() => expect(screen.getByText(METADATA_STRIP_FAILED_TEXT)).toBeTruthy());
    expect(f.sendMedia).toHaveBeenCalledTimes(1);
    expect(f.sendMedia).toHaveBeenCalledWith(f.id, expect.objectContaining({ uri, kind: media }));
    return METADATA_STRIP_FAILED_TEXT;
  }

  it.each(matrix)("renders the same modal in $mode mode on $name", async (platform) => {
    const f = await open(platform, platform.mode);
    const kind: Trigger = platform.shadows ? "rejected media" : "failed send";
    const message = await trigger(f, kind);
    assertAppearance(platform, platform.mode, message);
    await dismiss("card tap", message);
    assertDismissed(message);
  });

  const cases = (["failed send", "rejected media"] as Trigger[]).flatMap((kind, i) =>
    (["card tap", "backdrop tap", "back button", "timeout"] as Dismissal[]).map((method, j) => {
      const p = matrix[(i * 4 + j) % matrix.length]!;
      return { kind, method, p, mode: modes[(i + j) % 2]!, platform: p.name };
    }),
  );

  it.each(cases)("dismisses $kind via $method ($platform, $mode)", async ({ kind, method, p, mode }) => {
    const f = await open(p, mode);
    const message = await trigger(f, kind);
    assertAppearance(p, mode, message);

    await dismiss(method, message);
    assertDismissed(message);
    expect(screen.getByTestId(room.prefix + "-composer-input")).toBeTruthy();

    // A fresh error can appear immediately and gets its own full timeout.
    await advance(100);
    const next = await triggerNext(f);
    assertAppearance(p, mode, next);
    await advance(4499);
    expect(screen.getByTestId(CARD)).toBeTruthy();
    await advance(1);
    assertDismissed(next);
  });

  async function triggerNext(f: ReturnType<typeof fixture>) {
    const uri = "file:///recordings/" + randomId("video");
    freezeTime();
    await act(async () => {
      mockFinish.video!({ uri, durationMs: 1800 });
    });
    await waitFor(() => expect(screen.getByText(METADATA_STRIP_FAILED_TEXT)).toBeTruthy());
    expect(f.sendMedia).toHaveBeenLastCalledWith(f.id, expect.objectContaining({ uri, kind: "video" }));
    return METADATA_STRIP_FAILED_TEXT;
  }

  it("updates an open modal when the theme changes", async () => {
    const p = platforms[2]!;
    const f = await open(p, "light");
    const message = await trigger(f, "rejected media");
    assertAppearance(p, "light", message);
    await act(async () => {
      useThemeStore.setState({ mode: "dark" });
    });
    assertAppearance(p, "dark", message);
  });
});
