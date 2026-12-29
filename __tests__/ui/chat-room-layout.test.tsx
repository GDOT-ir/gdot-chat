import React, { Profiler } from "react";
import { StyleSheet, type TextStyle, type ViewStyle } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import {
  act,
  cleanup,
  fireEvent,
  screen,
  waitFor,
} from "@testing-library/react-native";

import ChatRoomScreen from "@/app/ChatRoom";
import GroupRoomScreen from "@/app/GroupRoom";
import type { LocalAttachment, LocalMessage } from "@/lib/db/types";
import { AppServicesProvider } from "@/lib/services/app-services-context";
import { selectColors, useThemeStore } from "@/stores/theme-store";
import {
  READ_RECEIPTS_TOGGLE_ID,
  useSettingsStore,
} from "@/stores/settings-store";
import { mockAppServices, randomId, renderWithServices } from "./helpers";

const mockScrollToEnd = jest.fn();
const mockListRenders: {
  testID: string;
  data: { id: string; fileName?: string }[];
}[] = [];
const mockBarRenders: string[] = [];

jest.mock("@shopify/flash-list", () => {
  const React = require("react") as typeof import("react");
  const { FlatList } = require("react-native") as typeof import("react-native");
  return {
    FlashList: React.forwardRef(function FlashList(
      props: { testID: string; data: { id: string; fileName?: string }[] },
      ref: React.ForwardedRef<unknown>,
    ) {
      mockListRenders.push({ testID: props.testID, data: props.data ?? [] });
      React.useImperativeHandle(ref, () => ({
        scrollToEnd: mockScrollToEnd,
        scrollToOffset: mockScrollToEnd,
        scrollToIndex: mockScrollToEnd,
      }));
      return React.createElement(FlatList, props as never);
    }),
  };
});

jest.mock("@/components/chat/room-layout", () => {
  const React = require("react") as typeof import("react");
  const actual = jest.requireActual(
    "@/components/chat/room-layout",
  ) as typeof import("@/components/chat/room-layout");
  return {
    ...actual,
    RoomBottomBar: (
      props: React.ComponentProps<typeof actual.RoomBottomBar>,
    ) => {
      if (props.testID) mockBarRenders.push(props.testID);
      return React.createElement(actual.RoomBottomBar, props);
    },
  };
});

jest.mock("react-native-keyboard-controller", () => {
  const React = require("react") as typeof import("react");
  const { View } = require("react-native") as typeof import("react-native");
  const base = require("react-native-keyboard-controller/jest");
  const state: { isVisible: boolean; height: number; progress?: number } = {
    isVisible: false,
    height: 0,
  };
  const progress = () => state.progress ?? (state.isVisible ? 1 : 0);
  const shared = (get: () => number) => ({
    get value() {
      return get();
    },
  });
  // Simulate the native keyboard-controller view using the same state as the inner inset.
  function KeyboardAvoidingView({
    children,
    style,
    ...props
  }: {
    children?: React.ReactNode;
    style?: unknown;
  }) {
    return React.createElement(
      View,
      {
        ...props,
        style: [style as never, { paddingBottom: progress() * state.height }],
      },
      children,
    );
  }
  return {
    ...base,
    __keyboardTestState: state,
    KeyboardAvoidingView,
    useKeyboardState: (selector?: (s: typeof state) => unknown) =>
      selector ? selector(state) : state,
    useKeyboardContext: () => ({
      reanimated: {
        progress: shared(progress),
        height: shared(() => -progress() * state.height),
      },
    }),
  };
});

const router = jest.requireMock("expo-router") as {
  useLocalSearchParams: jest.Mock;
};
const keyboard = (
  jest.requireMock("react-native-keyboard-controller") as {
    __keyboardTestState: {
      isVisible: boolean;
      height: number;
      progress?: number;
    };
  }
).__keyboardTestState;
const insets = (
  jest.requireMock("react-native-safe-area-context") as {
    __safeAreaTestInsets: { top: number; bottom: number };
  }
).__safeAreaTestInsets;

type HostNode = {
  type: string;
  props: Record<string, unknown> & { testID?: string; style?: unknown };
  children: (HostNode | string)[] | null;
  parent: HostNode | null;
};

const hidden = { includeHiddenElements: true };
const rooms = [
  { mode: "chat", Screen: ChatRoomScreen },
  { mode: "group", Screen: GroupRoomScreen },
] as const;
type Room = (typeof rooms)[number];

function flat(style: unknown): TextStyle & ViewStyle {
  return (StyleSheet.flatten(style as never) ?? {}) as TextStyle & ViewStyle;
}
function node(id: string): HostNode {
  return screen.getByTestId(id, hidden) as unknown as HostNode;
}
function between(min: number, max: number) {
  return min + Math.floor(Math.random() * (max - min + 1));
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
async function settle() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 100));
  });
}



function setKeyboard(progress: number) {
  keyboard.isVisible = progress > 0;
  keyboard.height = 260 + between(0, 100);
  keyboard.progress = progress === 0 || progress === 1 ? undefined : progress;
}

function fixture(room: Room, options: { pendingInvite?: boolean; delayInvite?: boolean } = {}) {
  const id = randomId(room.mode);
  const peerId = randomId("peer");
  const peerDevice = randomId("device");
  const peerName = randomId("name");
  const listeners = new Set<(ids: string[] | null) => void>();
  let rows: LocalMessage[] = [];
  const attachments = new Map<string, LocalAttachment>();
  const invite = deferred<void>();
  if (!options.delayInvite) invite.resolve();
  let attachmentGate: Promise<void> = Promise.resolve();
  const reloadListeners = async () => {
    await act(async () => {
      for (const listener of listeners) listener([id]);
      await new Promise((r) => setTimeout(r, 100));
    });
  };

  const base = mockAppServices();
  const services = mockAppServices({
    messageStore: {
      listByConversation: jest.fn(async (conversationId: string) =>
        conversationId === id ? rows.map((m) => ({ ...m })) : [],
      ),
    } as never,
    attachmentStore: {
      get: jest.fn(async (attachmentId: string) => {
        await attachmentGate;
        return attachments.get(attachmentId) ?? null;
      }),
    } as never,
    conversationStore: {
      getById: jest.fn(async () => ({
        id,
        peerUserId: peerId,
        peerDeviceId: peerDevice,
        peerUsername: peerName,
      })),
      listAll: jest.fn(async () => []),
    } as never,
    groupStore: {
      getGroup: jest.fn(async () => {
        await invite.promise;
        return {
          id,
          title: peerName,
          inviteState: options.pendingInvite ? "pending" : "accepted",
          invitedByUserId: options.pendingInvite ? peerId : null,
        };
      }),
      touchPreview: jest.fn(async () => undefined),
      listMembers: jest.fn(async () => [
        { userId: peerId, username: peerName, role: "member", leftAt: null },
      ]),
    } as never,
    syncService: {
      ...base.syncService,
      sendOutgoing: jest.fn(),
      sendOutgoingMedia: jest.fn(),
      sendGroupOutgoingMedia: jest.fn(),
      onMessagesChanged: (listener: (ids: string[] | null) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      getGroupReceiptAggregate: jest.fn(async () => null),
    } as never,
  });

  const requestSenderKey = "user:" + peerId;
  const params = { id, name: peerName };
  router.useLocalSearchParams.mockReturnValue(params);

  function makeMessage(
    direction: "outgoing" | "incoming",
    status: LocalMessage["status"] = direction === "outgoing" ? "pending" : "delivered",
  ): LocalMessage {
    return {
      id: randomId("message"),
      clientId: randomId("client"),
      conversationId: id,
      direction,
      kind: "text",
      plaintext: randomId("text"),
      status,
      senderDeviceId: direction === "outgoing" ? randomId("self") : peerDevice,
      senderUserId: direction === "outgoing" ? undefined : peerId,
      createdAt: 1000 + rows.length * 1000 + between(0, 100),
    } as LocalMessage;
  }

  const Screen = room.Screen;
  const tree = (
    <>
      <Screen />
      
    </>
  );

  return {
    id,
    services,
    invite,
    makeMessage,
    get rows() {
      return rows;
    },
    seed(message: LocalMessage) {
      rows = [...rows, message];
      return message;
    },
    async add(message: LocalMessage) {
      rows = [...rows, message];
      await reloadListeners();
    },
    async update(messageId: string, status: LocalMessage["status"]) {
      rows = rows.map((m) => (m.id === messageId ? { ...m, status } : m));
      await reloadListeners();
    },
    attachment(message: LocalMessage, gate: Promise<void>) {
      const attachmentId = randomId("attachment");
      attachmentGate = gate;
      message.kind = "file";
      message.attachmentId = attachmentId;
      const fileName = randomId("file") + ".txt";
      attachments.set(attachmentId, {
        attachmentId,
        messageId: message.id,
        kind: "file",
        mimeType: "text/plain",
        fileName,
        plainSizeBytes: 20,
        chunkSize: 20,
        chunkCount: 1,
        mediaKey: new Uint8Array(32),
        noncePrefix: new Uint8Array(8),
        transferState: "available",
      } as unknown as LocalAttachment);
      rows = [...rows, message];
      return fileName;
    },
    asRequest() {
      services.syncService.listMessageRequests = jest.fn(async () => [
        {
          id: randomId("request"),
          serverEnvelopeId: randomId("envelope"),
          senderUserId: peerId,
          senderDeviceId: peerDevice,
          senderUsername: peerName,
          kind: "message_request",
          messageType: 3,
          ciphertext: new Uint8Array([1]),
          errorClass: "message_request",
          errorName: "unknown_sender",
          createdAt: 1000,
          status: "pending",
          updatedAt: 1000,
        },
      ]) as never;
      router.useLocalSearchParams.mockReturnValue({
        id: "",
        name: peerName,
        requestSenderKey,
        requestUsername: peerName,
        requestUserId: peerId,
        requestDeviceId: peerDevice,
      });
    },
    async render() {
      const view = await renderWithServices(tree, services);
      return {
        view,
        async rerender() {
          await view.rerender(
            <GestureHandlerRootView style={{ flex: 1 }}>
              <AppServicesProvider value={services}>{React.cloneElement(tree, {}, <Screen />)}</AppServicesProvider>
            </GestureHandlerRootView>,
          );
        },
      };
    },
  };
}

function assertBottomBar(room: Room, barId: string, controlId: string, basePadding: number, open: boolean) {
  const outer = node(room.mode + "-bottom-inset");
  const bar = node(barId);
  const control = node(controlId);
  const barStyle = flat(bar.props.style);
  expect(barStyle.backgroundColor).toBe(selectColors(useThemeStore.getState()).surfaceElevated);
  expect(barStyle.paddingBottom).toBe(basePadding + (open ? 0 : insets.bottom));
  expect(flat(node(room.mode + "-keyboard-avoid").props.style).paddingBottom ?? 0).toBe(
    open ? keyboard.height : 0,
  );

  let foundBar = false;
  for (let cursor: HostNode | null = control; cursor; cursor = cursor.parent) {
    if (cursor === bar) {
      foundBar = true;
    } else if (foundBar) {
      const style = flat(cursor.props.style);
      const padding = style.paddingBottom ?? style.paddingVertical ?? style.padding ?? 0;
      if (cursor === node(room.mode + "-keyboard-avoid")) {
        expect(padding).toBe(open ? keyboard.height : 0);
      } else {
        expect(padding).toBe(0);
      }
      expect(style.marginBottom ?? 0).toBe(0);
    }
    if (cursor === outer) break;
  }
  expect(foundBar).toBe(true);
  // The bottom bar is the final layout child, so its background reaches the screen edge.
  expect(bar.parent?.children?.at(-1)).toBe(bar);
}

beforeEach(() => {
  keyboard.isVisible = false;
  keyboard.height = 0;
  delete keyboard.progress;
  insets.bottom = 0;
  insets.top = 0;
  mockListRenders.length = 0;
  mockBarRenders.length = 0;
  mockScrollToEnd.mockClear();
  useSettingsStore.getState().resetTogglesToDefaults();
  useSettingsStore.setState((state) => ({
    toggles: { ...state.toggles, [READ_RECEIPTS_TOGGLE_ID]: true },
  }));
});

afterEach(async () => {
  await cleanup();
  keyboard.isVisible = false;
  keyboard.height = 0;
  delete keyboard.progress;
  insets.bottom = 0;
  insets.top = 0;
});

describe.each(rooms)("$mode room layout", (room) => {
  const barId = room.mode + "-composer-bar";
  const inputId = room.mode + "-composer-input";
  const listId = room.mode + "-message-list";

  const cases = [false, true].flatMap((open) =>
    (["none", "gesture", "three-button"] as const).map((navigation) => ({
      open,
      navigation,
    })),
  );

  it.each(cases)(
    "handles $navigation inset when entering with keyboard open=$open and cycles repeatedly",
    async ({ open, navigation }) => {
      insets.bottom =
        navigation === "none"
          ? 0
          : navigation === "gesture"
            ? between(16, 28)
            : between(40, 56);
      setKeyboard(open ? 1 : 0);
      const f = fixture(room);
      const view = await f.render();
      await waitFor(() => expect(screen.getByTestId(inputId)).toBeTruthy());
      assertBottomBar(room, barId, inputId, 10, open);
      await settle();
      expect(screen.getByTestId(inputId).props.autoFocus).not.toBe(true);

      const cycles = between(2, 4);
      for (let i = 0; i < cycles; i++) {
        setKeyboard(1);
        await view.rerender();
        assertBottomBar(room, barId, inputId, 10, true);

        setKeyboard(0);
        await view.rerender();
        assertBottomBar(room, barId, inputId, 10, false);
      }
    },
  );

  it("coordinates intermediate keyboard progress with the inner safe area", async () => {
    insets.bottom = between(40, 56);
    const f = fixture(room);
    const view = await f.render();
    await waitFor(() => expect(screen.getByTestId(inputId)).toBeTruthy());
    keyboard.height = insets.bottom * 4;
    keyboard.isVisible = true;
    keyboard.progress = 0.125;
    await view.rerender();
    const outer = flat(node(room.mode + "-keyboard-avoid").props.style).paddingBottom as number;
    const inner = flat(node(barId).props.style).paddingBottom as number;
    expect(outer).toBeCloseTo(keyboard.height * 0.125);
    expect(outer + inner).toBeCloseTo(10 + insets.bottom);
  });

  it.each(["outgoing", "incoming"] as const)(
    "keeps the first %s message stable across delivery updates",
    async (direction) => {
      const f = fixture(room);
      await f.render();
      await waitFor(() => expect(screen.getByTestId(inputId)).toBeTruthy());
      await settle();

      const message = f.makeMessage(direction, direction === "outgoing" ? "waiting_for_peer_key" : "delivered");
      await f.add(message);
      await waitFor(() => expect(screen.getByText(message.plaintext!)).toBeTruthy());

      const snapshot = () => {
        const bubble = flat(node("message-bubble-" + message.id).props.style);
        const status = screen.queryByTestId("delivery-status-slot-" + message.id, hidden);
        return {
          bubble,
          list: flat(node(listId).props.contentContainerStyle),
          slot: status ? flat(status.props.style) : null,
        };
      };
      const initial = snapshot();

      if (direction === "outgoing") {
        expect(screen.getByLabelText("Waiting for secure delivery", hidden)).toBeTruthy();
        await fireEvent.press(screen.getByRole("button", {
          name: "Waiting for secure delivery",
          ...hidden,
        }));
        expect(screen.getByTestId("delivery-waiting-notice", hidden)).toBeTruthy();
        await fireEvent.press(screen.getByLabelText("Close delivery notice", hidden));
      }

      for (const status of ["pending", "sent", "delivered", "read"] as const) {
        await f.update(message.id, status === "read" || direction === "outgoing" ? status : "delivered");
        await waitFor(() => {
          const data = node(listId).props.data as { id: string; deliveryStatus?: string }[];
          if (direction === "outgoing") {
            expect(data[0]?.deliveryStatus).toBe(status);
          } else {
            expect(data[0]?.id).toBe(message.id);
          }
        });
        expect(snapshot()).toEqual(initial);
        if (direction === "outgoing") {
          const label = {
            pending: "Sending",
            sent: "Sent",
            delivered: "Delivered",
            read: "Read",
          }[status];
          expect(screen.getByLabelText(label, hidden)).toBeTruthy();
        } else {
          expect(screen.queryByTestId("delivery-status-slot-" + message.id, hidden)).toBeNull();
        }
      }
      expect(mockScrollToEnd).not.toHaveBeenCalled();
    },
  );

  it("uses separators and outer bottom spacing and does not jump away from older history", async () => {
    const f = fixture(room);
    const count = between(3, 6);
    for (let i = 0; i < count; i++) f.seed(f.makeMessage(i % 2 ? "outgoing" : "incoming", "sent"));
    await f.render();
    await waitFor(() => {
      expect((node(listId).props.data as unknown[]).length).toBe(count);
    });
    await settle();

    const list = node(listId);
    const content = flat(list.props.contentContainerStyle);
    expect(content.gap).toBeUndefined();
    expect(content.rowGap).toBeUndefined();
    expect(content.columnGap).toBeUndefined();
    expect(content.paddingBottom ?? 0).toBe(0);
    expect(content.paddingTop).toBe(16);
    expect(flat(list.props.style).marginBottom).toBe(16);
    expect(list.props.ItemSeparatorComponent).toBeTruthy();

    const config = list.props.maintainVisibleContentPosition as {
      startRenderingFromBottom: boolean;
      autoscrollToBottomThreshold: number;
      animateAutoScrollToBottom: boolean;
    };
    expect(config.startRenderingFromBottom).toBe(true);
    expect(config.autoscrollToBottomThreshold).toBeGreaterThan(0);
    expect(config.autoscrollToBottomThreshold).toBeLessThanOrEqual(0.5);
    expect(config.animateAutoScrollToBottom).toBe(false);

    expect(screen.getAllByTestId("room-message-separator", hidden).length).toBeGreaterThan(0);
    for (const separator of screen.getAllByTestId("room-message-separator", hidden)) {
      expect(flat(separator.props.style).height).toBe(12);
    }

    await fireEvent.scroll(screen.getByTestId(listId, hidden), {
      nativeEvent: {
        contentOffset: { x: 0, y: 0 },
        contentSize: { width: 390, height: 3000 },
        layoutMeasurement: { width: 390, height: 600 },
      },
    });
    const next = f.makeMessage("incoming");
    await f.add(next);
    await settle();
    await f.update(f.rows[0]!.id, "read");
    await settle();
    expect((node(listId).props.data as unknown[]).length).toBe(count + 1);
    expect(mockScrollToEnd).not.toHaveBeenCalled();
  });

  it("publishes initial attachments together with their messages", async () => {
    const f = fixture(room);
    const gate = deferred<void>();
    const message = f.makeMessage("outgoing", "sent");
    const fileName = f.attachment(message, gate.promise);
    await f.render();
    await settle();
    expect(mockListRenders.every((r) => r.data.length === 0)).toBe(true);

    await act(async () => {
      gate.resolve();
    });
    await waitFor(() => expect(screen.getByText(fileName, hidden)).toBeTruthy());
    const populated = mockListRenders.filter((r) => r.data.length > 0);
    expect(populated.length).toBeGreaterThan(0);
    for (const render of populated) {
      expect(render.data[0]?.fileName).toBe(fileName);
    }
  });
});

describe("requests and group invites", () => {
  it.each([0, 1, 2])("extends the message-request action background through inset case %s", async (kind) => {
    insets.bottom = kind === 0 ? 0 : kind === 1 ? between(16, 28) : between(40, 56);
    setKeyboard(kind === 2 ? 1 : 0);
    const f = fixture(rooms[0]);
    f.asRequest();
    const view = await f.render();
    await waitFor(() => expect(screen.getByTestId("chat-request-accept-button", hidden)).toBeTruthy());
    assertBottomBar(rooms[0], "chat-request-action-bar", "chat-request-accept-button", 12, kind === 2);

    for (const open of [true, false, true, false]) {
      setKeyboard(open ? 1 : 0);
      await view.rerender();
      assertBottomBar(rooms[0], "chat-request-action-bar", "chat-request-accept-button", 12, open);
    }
  });

  it("never renders the group composer before a delayed pending invite resolves", async () => {
    insets.bottom = between(20, 48);
    const f = fixture(rooms[1], { pendingInvite: true, delayInvite: true });
    const Marker = rooms[1].Screen;
    await renderWithServices(
      <Profiler id="group-invite" onRender={() => undefined}>
        <Marker />
        
      </Profiler>,
      f.services,
    );
    await settle();
    expect(screen.queryByTestId("group-composer-input", hidden)).toBeNull();
    expect(screen.queryByTestId("group-invite-banner", hidden)).toBeNull();

    await act(async () => {
      f.invite.resolve();
    });
    await waitFor(() => expect(screen.getByTestId("group-invite-banner", hidden)).toBeTruthy());
    expect(screen.queryByTestId("group-composer-input", hidden)).toBeNull();
    expect(mockBarRenders).not.toContain("group-composer-bar");
    const bar = node("group-invite-bottom-bar");
    expect(flat(bar.props.style).paddingBottom).toBe(insets.bottom);
    expect(flat(bar.props.style).backgroundColor).toBe(selectColors(useThemeStore.getState()).surfaceElevated);
    expect(flat(node("group-bottom-inset").props.style).paddingBottom ?? 0).toBe(0);
  });
});
