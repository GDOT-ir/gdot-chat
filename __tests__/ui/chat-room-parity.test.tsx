import { GestureHandlerRootView } from "react-native-gesture-handler";
import React from "react";
import { Platform, StyleSheet } from "react-native";
import { screen, waitFor } from "@testing-library/react-native";

import { computeKeyboardVerticalOffset } from "@/hooks/use-keyboard-vertical-offset";
import ChatRoomScreen from "@/app/ChatRoom";
import GroupRoomScreen from "@/app/GroupRoom";
import { AppServicesProvider } from "@/lib/services/app-services-context";
import { mockAppServices, randomId, renderWithServices } from "./helpers";

// Controllable measured offset; the measurement itself is covered by the pure-rule tests.
const mockKeyboardOffset = { fn: jest.fn(() => 0) };
jest.mock("@/hooks/use-keyboard-vertical-offset", () => {
  const actual = jest.requireActual("@/hooks/use-keyboard-vertical-offset");
  return {
    ...actual,
    useKeyboardVerticalOffset: () => ({
      ref: { current: null },
      offset: mockKeyboardOffset.fn(),
      onLayout: jest.fn(),
    }),
  };
});

const expoRouter = jest.requireMock("expo-router") as {
  useLocalSearchParams: jest.Mock;
};

function servicesWithDraft(conversationId: string, draftText: string) {
  const draftStore = {
    get: jest.fn(async (id: string) =>
      id === conversationId ? draftText : "",
    ),
    set: jest.fn(async () => undefined),
    clear: jest.fn(async () => undefined),
  };
  return mockAppServices({
    draftStore: draftStore as never,
    messageStore: {
      listByConversation: jest.fn(async () => []),
    } as never,
    conversationStore: {
      getById: jest.fn(async () => ({
        id: conversationId,
        peerUserId: randomId("peer"),
        peerDeviceId: randomId("dev"),
        peerUsername: "peer",
      })),
    } as never,
    attachmentStore: { get: jest.fn(async () => null) } as never,
    syncService: {
      sendOutgoing: jest.fn(),
      sendOutgoingMedia: jest.fn(),
      sendGroupOutgoing: jest.fn(),
      sendGroupOutgoingMedia: jest.fn(),
      sendReaction: jest.fn(),
      getGroupReceiptAggregate: jest.fn(async () => null),
      markGroupMessagesRead: jest.fn(async () => undefined),
      setReactionAppliedHandler: jest.fn(),
      retryIdentityQuarantine: jest.fn(),
    } as never,
    signalService: {
      getIdentityTrust: jest.fn(async () => ({ keyChanged: false })),
      acceptNewIdentityKey: jest.fn(),
      getSafetyNumber: jest.fn(async () => "12345678901234567890"),
    } as never,
    identityStore: {
      getLocalIdentity: jest.fn(async () => ({
        userId: randomId("u"),
        deviceId: randomId("d"),
      })),
    } as never,
    groupStore: {
      getGroup: jest.fn(async () => ({ id: conversationId })),
      touchPreview: jest.fn(),
      listMembers: jest.fn(async () => []),
    } as never,
  });
}

describe("composer draft restore", () => {
  it("restores GroupRoom draft from draftStore on mount", async () => {
    const groupId = randomId("gid");
    const draftText = `draft_${randomId("t")}`;
    expoRouter.useLocalSearchParams.mockReturnValue({
      id: groupId,
      name: "Draft Group",
    });
    await renderWithServices(
      <GroupRoomScreen />,
      servicesWithDraft(groupId, draftText),
    );
    await waitFor(() => {
      expect(screen.getByTestId("group-composer-input").props.value).toBe(
        draftText,
      );
    });
  });

  it("restores ChatRoom draft from draftStore on mount", async () => {
    const chatId = randomId("cid");
    const draftText = `chat_draft_${randomId("t")}`;
    expoRouter.useLocalSearchParams.mockReturnValue({
      id: chatId,
      name: "Peer",
    });
    await renderWithServices(
      <ChatRoomScreen />,
      servicesWithDraft(chatId, draftText),
    );
    await waitFor(() => {
      expect(screen.getByTestId("chat-composer-input").props.value).toBe(
        draftText,
      );
    });
  });
});

const keyboardTestState = (
  jest.requireMock("react-native-keyboard-controller") as {
    __keyboardTestState: { isVisible: boolean; height: number };
  }
).__keyboardTestState;
const safeAreaTestInsets = (
  jest.requireMock("react-native-safe-area-context") as {
    __safeAreaTestInsets: { top: number; bottom: number };
  }
).__safeAreaTestInsets;

describe("KeyboardAvoidingView chrome (react-native-keyboard-controller)", () => {
  const rooms = [
    { name: "ChatRoom", Screen: ChatRoomScreen, testID: "chat-keyboard-avoid", insetID: "chat-bottom-inset", kind: "cid" },
    { name: "GroupRoom", Screen: GroupRoomScreen, testID: "group-keyboard-avoid", insetID: "group-bottom-inset", kind: "gid" },
  ] as const;

  afterEach(() => {
    keyboardTestState.isVisible = false;
    safeAreaTestInsets.bottom = 0;
  });

  const bottomPadding = (testID: string) =>
    (StyleSheet.flatten(screen.getByTestId(testID).props.style) as {
      paddingBottom?: number;
    }).paddingBottom;

  describe("measured keyboard offset", () => {
    const originalOS = Platform.OS;
    afterEach(() => {
      Platform.OS = originalOS;
    });

    it.each(rooms)(
      "$name passes the measured offset from useKeyboardVerticalOffset to the KAV",
      async ({ Screen, testID, kind }) => {
        const offset = 50 + Math.floor(Math.random() * 80) + 0.5;
        mockKeyboardOffset.fn.mockReturnValue(offset);
        const id = randomId(kind);
        expoRouter.useLocalSearchParams.mockReturnValue({ id, name: "KAV" });
        await renderWithServices(<Screen />, servicesWithDraft(id, ""));
        await waitFor(() => {
          expect(screen.getByTestId(testID).props.keyboardVerticalOffset).toBe(
            offset,
          );
        });
        expect(screen.getByTestId(testID).props.behavior).toBe("padding");
      },
    );

    it("Android: offset = measured top + status-bar (top) inset", () => {
      const top = 30 + Math.random() * 60;
      const topInset = 10 + Math.random() * 30;
      expect(computeKeyboardVerticalOffset(top, "android", topInset)).toBeCloseTo(
        top + topInset,
        6,
      );
    });

    it("iOS: offset = measured top only (window coords start at the screen top)", () => {
      const top = 60 + Math.random() * 60;
      expect(computeKeyboardVerticalOffset(top, "ios", 47)).toBeCloseTo(top, 6);
    });

    it("ignores invalid / negative measurements", () => {
      expect(computeKeyboardVerticalOffset(Number.NaN, "android", 20)).toBe(20);
      expect(computeKeyboardVerticalOffset(-5, "ios", 20)).toBe(0);
      expect(computeKeyboardVerticalOffset(10, "android", Number.NaN)).toBe(10);
    });
  });

  it.each(rooms)(
    "$name keeps the bottom safe-area inset while the keyboard is closed and drops it while open",
    async ({ Screen, insetID, kind }) => {
      const id = randomId(kind);
      // Random inset simulating a device gesture/navigation bar.
      const bottom = 20 + Math.floor(Math.random() * 40);
      safeAreaTestInsets.bottom = bottom;
      keyboardTestState.isVisible = false;
      expoRouter.useLocalSearchParams.mockReturnValue({ id, name: "Inset" });
      const services = servicesWithDraft(id, "");
      const view = await renderWithServices(<Screen />, services);
      await waitFor(() => {
        expect(bottomPadding(insetID)).toBe(bottom);
      });

      keyboardTestState.isVisible = true;
      await view.rerender(
        <GestureHandlerRootView style={{ flex: 1 }}><AppServicesProvider value={services}>
          <Screen />
        </AppServicesProvider></GestureHandlerRootView>,
      );
      await waitFor(() => {
        expect(bottomPadding(insetID)).toBe(0);
      });

      keyboardTestState.isVisible = false;
      await view.rerender(
        <GestureHandlerRootView style={{ flex: 1 }}><AppServicesProvider value={services}>
          <Screen />
        </AppServicesProvider></GestureHandlerRootView>,
      );
      await waitFor(() => {
        expect(bottomPadding(insetID)).toBe(bottom);
      });
    },
  );

  it("both rooms use the same KAV wiring (source parity, no RN KAV, measured offset, conditional bottom inset)", () => {
    const fs = require("fs") as typeof import("fs");
    const path = require("path") as typeof import("path");
    const read = (f: string) =>
      fs.readFileSync(path.join(__dirname, "..", "..", "app", f), "utf8");
    for (const file of ["ChatRoom.tsx", "GroupRoom.tsx"]) {
      const src = read(file);
      expect(src).toMatch(
        /import \{[^}]*KeyboardAvoidingView[^}]*\} from "react-native-keyboard-controller"/,
      );
      // The RN core KAV must not be imported from "react-native".
      const rnImport = src.match(/import \{([^}]*)\} from "react-native";/);
      expect(rnImport?.[1] ?? "").not.toContain("KeyboardAvoidingView");
      expect(src).toContain("keyboardVerticalOffset={keyboardVerticalOffset}");
      expect(src).toContain("useKeyboardVerticalOffset()");
      expect(src).toContain("onLayout={onKeyboardLayout}");
      // No header-height-based or hardcoded offset.
      expect(src).not.toContain("useHeaderHeight");
      expect(src).not.toContain("KEYBOARD_EXTRA_OFFSET");
      expect(src).not.toMatch(/keyboardVerticalOffset=\{\s*\d/);
      // Bottom inset only while the keyboard is closed.
      expect(src).toContain("useKeyboardState((state) => state.isVisible)");
      expect(src).toContain(
        "paddingBottom: keyboardVisible ? 0 : insets.bottom",
      );
      expect(src).not.toContain("<SafeAreaView");
      // FEAT-27: both rooms discard an in-progress voice recording on screen blur.
      expect(src).toMatch(/<RoomComposer[\s\S]*?\bdiscardVoiceOnBlur\b[\s\S]*?\/>/);
    }
  });

  it("root layout wraps the app in KeyboardProvider", () => {
    const fs = require("fs") as typeof import("fs");
    const path = require("path") as typeof import("path");
    const src = fs.readFileSync(
      path.join(__dirname, "..", "..", "app", "_layout.tsx"),
      "utf8",
    );
    expect(src).toContain('from "react-native-keyboard-controller"');
    expect(src.indexOf("<KeyboardProvider>")).toBeGreaterThan(-1);
    expect(src.indexOf("<KeyboardProvider>")).toBeLessThan(
      src.indexOf("<AppServicesProvider>"),
    );
    expect(src.indexOf("</KeyboardProvider>")).toBeGreaterThan(
      src.indexOf("</AppServicesProvider>"),
    );
  });
});

describe("swipe-back roots", () => {
  it("exposes GroupRoom swipe root", async () => {
    const groupId = randomId("gid");
    expoRouter.useLocalSearchParams.mockReturnValue({
      id: groupId,
      name: "Swipe",
    });
    await renderWithServices(
      <GroupRoomScreen />,
      servicesWithDraft(groupId, ""),
    );
    await waitFor(() => {
      expect(screen.getByTestId("group-swipe-root")).toBeTruthy();
    });
  });

  it("exposes ChatRoom swipe root", async () => {
    const chatId = randomId("cid");
    expoRouter.useLocalSearchParams.mockReturnValue({
      id: chatId,
      name: "Swipe",
    });
    await renderWithServices(
      <ChatRoomScreen />,
      servicesWithDraft(chatId, ""),
    );
    await waitFor(() => {
      expect(screen.getByTestId("chat-swipe-root")).toBeTruthy();
    });
  });
});
