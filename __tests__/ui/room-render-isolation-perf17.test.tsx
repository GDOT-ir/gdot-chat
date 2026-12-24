/**
 * PERF-17 render isolation & React Compiler cleanliness tests for ChatRoom and GroupRoom.
 * Every test creates its own isolated IDs, stores, and services.
 */
import fs from "node:fs";
import path from "node:path";
import React from "react";
import { act, fireEvent, screen, userEvent, waitFor } from "@testing-library/react-native";
import ChatRoomScreen from "@/app/ChatRoom";
import GroupRoomScreen from "@/app/GroupRoom";
import { RoomReactionOverlay, type RoomReactionOverlayHandle } from "@/components/chat/room-reaction-overlay";
import { RoomVideoOverlay, type RoomVideoOverlayHandle } from "@/components/chat/room-composer";
import { useInputStore } from "@/stores/input-store";
import { mockAppServices, randomId, renderWithServices } from "./helpers";

const mockRowRenderCounts = new Map<string, number>();

jest.mock("@/components/chat/chat-message-row", () => {
  const actual = jest.requireActual("@/components/chat/chat-message-row");
  const ReactActual = jest.requireActual("react") as typeof import("react");
  const Wrapped = ReactActual.memo(function CountingChatMessageRow(
    props: React.ComponentProps<typeof actual.ChatMessageRow>,
  ) {
    const id = props.item.id;
    mockRowRenderCounts.set(id, (mockRowRenderCounts.get(id) ?? 0) + 1);
    return ReactActual.createElement(actual.ChatMessageRow, props);
  });
  return {
    ...actual,
    ChatMessageRow: Wrapped,
  };
});

type MockRecorderState = {
  isRecording: boolean;
  isLocked: boolean;
  elapsedMs: number;
};

let mockVoiceState: MockRecorderState = {
  isRecording: false,
  isLocked: false,
  elapsedMs: 0,
};

jest.mock("@/hooks/use-voice-recorder", () => ({
  useVoiceRecorder: () => ({
    ...mockVoiceState,
    lock: jest.fn(),
    start: jest.fn(async () => true),
    finish: jest.fn(async () => null),
    discard: jest.fn(async () => undefined),
    audioRecorder: {},
  }),
}));


const expoRouter = jest.requireMock("expo-router") as {
  useLocalSearchParams: jest.Mock;
};

function makeLocalMessages(conversationId: string, count: number) {
  const base = Date.now() - count * 1000;
  return Array.from({ length: count }, (_, i) => ({
    id: `${conversationId}_m_${i}`,
    clientId: `c_${conversationId}_${i}`,
    conversationId,
    direction: i % 2 === 0 ? "incoming" : "outgoing",
    kind: "text",
    plaintext: `msg_${i}_${randomId("t")}`,
    status: "delivered",
    senderDeviceId: i % 2 === 0 ? "peer-dev" : "my-dev",
    senderUserId: i % 2 === 0 ? "peer-user" : "my-user",
    createdAt: base + i * 1000,
  }));
}

function makeServices(conversationId: string, rows: unknown[], isGroup: boolean) {
  return mockAppServices({
    draftStore: {
      get: jest.fn(async () => ""),
      set: jest.fn(async () => undefined),
      clear: jest.fn(async () => undefined),
    } as never,
    messageStore: {
      listByConversation: jest.fn(async () => rows),
    } as never,
    conversationStore: {
      getById: jest.fn(async () => ({
        id: conversationId,
        peerUserId: randomId("peer"),
        peerDeviceId: randomId("dev"),
        peerUsername: "Peer",
      })),
    } as never,
    attachmentStore: {
      get: jest.fn(async () => null),
      getMany: jest.fn(async () => new Map()),
      listByConversation: jest.fn(async () => []),
    } as never,
    syncService: {
      sendOutgoing: jest.fn(async () => undefined),
      sendOutgoingMedia: jest.fn(async () => undefined),
      sendGroupOutgoing: jest.fn(async () => undefined),
      sendGroupOutgoingMedia: jest.fn(async () => undefined),
      sendReaction: jest.fn(async () => undefined),
      getGroupReceiptAggregate: jest.fn(async () => null),
      markGroupMessagesRead: jest.fn(async () => undefined),
      setReactionAppliedHandler: jest.fn(),
      retryIdentityQuarantine: jest.fn(),
    } as never,
    identityStore: {
      getLocalIdentity: jest.fn(async () => ({ userId: "my-user", deviceId: "my-dev" })),
    } as never,
    ...(isGroup
      ? {
          groupStore: {
            getGroup: jest.fn(async () => ({ id: conversationId, title: "Perf Group" })),
            touchPreview: jest.fn(async () => undefined),
            listMembers: jest.fn(async () => []),
          } as never,
        }
      : {}),
  });
}

describe("PERF-17 ChatRoom / GroupRoom render isolation & compiler cleanliness", () => {
  beforeEach(() => {
    mockRowRenderCounts.clear();
    mockVoiceState = { isRecording: false, isLocked: false, elapsedMs: 0 };
    useInputStore.setState({ recordMode: "video", recordHintSeen: true });
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it("removes all react-hooks/refs bypasses from ChatRoom, GroupRoom, and extracted chat components", () => {
    const files = [
      "app/ChatRoom.tsx",
      "app/GroupRoom.tsx",
      "components/chat/room-composer.tsx",
      "components/chat/room-header.tsx",
      "components/chat/room-reaction-overlay.tsx",
      "components/chat/message-request-view.tsx",
      "components/chat/group-message-row.tsx",
    ];
    for (const rel of files) {
      const src = fs.readFileSync(path.join(process.cwd(), rel), "utf8");
      expect(src).not.toMatch(/eslint-disable.*react-hooks\/refs/);
    }
  });

  it.each([
    { name: "ChatRoom", Screen: ChatRoomScreen, inputId: "chat-composer-input", listId: "chat-message-list", sendId: "chat-composer-send", isGroup: false },
    { name: "GroupRoom", Screen: GroupRoomScreen, inputId: "group-composer-input", listId: "group-message-list", sendId: "group-composer-send-button", isGroup: true },
  ])("$name isolates typing, focus/blur, and composer interactions from message rows", async ({ Screen, inputId, listId, sendId, isGroup }) => {
    jest.useRealTimers();
    const id = randomId(isGroup ? "gid" : "cid");
    const rows = makeLocalMessages(id, 3);
    expoRouter.useLocalSearchParams.mockReturnValue({ id, name: "Perf Room" });
    await renderWithServices(<Screen />, makeServices(id, rows, isGroup));

    await waitFor(() => {
      expect(screen.getByTestId(listId)).toBeTruthy();
      expect(screen.getByTestId(inputId)).toBeTruthy();
      expect(mockRowRenderCounts.get(rows[0]!.id) ?? 0).toBeGreaterThan(0);
    });

    const baselineCounts = new Map(mockRowRenderCounts);
    const input = screen.getByTestId(inputId);

    // Focus, type several characters, and blur inside the isolated RoomComposer.
    fireEvent(input, "focus");
    const user = userEvent.setup();
    await user.type(input, "hello perf");
    await waitFor(() => {
      expect(screen.getByTestId(sendId)).toBeTruthy();
    });
    fireEvent(input, "blur");

    for (const row of rows) {
      expect(mockRowRenderCounts.get(row.id)).toBe(baselineCounts.get(row.id));
    }
  });

  it.each([
    { name: "ChatRoom", Screen: ChatRoomScreen, listId: "chat-message-list", isGroup: false },
    { name: "GroupRoom", Screen: GroupRoomScreen, listId: "group-message-list", isGroup: true },
  ])("$name keeps message rows untouched across 200ms recording HUD ticks", async ({ Screen, listId, isGroup }) => {
    const id = randomId(isGroup ? "gid" : "cid");
    const rows = makeLocalMessages(id, 2);
    mockVoiceState = { isRecording: true, isLocked: false, elapsedMs: 1000 };
    expoRouter.useLocalSearchParams.mockReturnValue({ id, name: "Tick Room" });
    await renderWithServices(<Screen />, makeServices(id, rows, isGroup));

    await waitFor(() => {
      expect(screen.getByTestId(listId)).toBeTruthy();
      expect(mockRowRenderCounts.get(rows[0]!.id) ?? 0).toBeGreaterThan(0);
    });

    const baselineCounts = new Map(mockRowRenderCounts);

    // Advance multiple 200ms recording HUD ticks.
    await act(async () => {
      mockVoiceState = { isRecording: true, isLocked: false, elapsedMs: 2400 };
      jest.advanceTimersByTime(1000);
    });

    for (const row of rows) {
      expect(mockRowRenderCounts.get(row.id)).toBe(baselineCounts.get(row.id));
    }
  });

  it("RoomReactionOverlay opens and closes imperatively without re-rendering sibling rows", async () => {
    const ref = React.createRef<RoomReactionOverlayHandle>();
    const onSelect = jest.fn(() => true);
    const onHighlightChange = jest.fn();
    let siblingRenders = 0;

    const Sibling = React.memo(function Sibling() {
      siblingRenders += 1;
      return null;
    });

    await renderWithServices(
      <>
        <Sibling />
        <RoomReactionOverlay ref={ref} onSelect={onSelect} onHighlightChange={onHighlightChange} />
      </>,
      makeServices(randomId("cid"), [], false),
    );

    const before = siblingRenders;
    await act(async () => {
      ref.current?.open("m-1", { x: 120, y: 240 });
    });
    await act(async () => {
      ref.current?.close();
    });
    expect(siblingRenders).toBe(before);
  });

  it("RoomVideoOverlay updates elapsedMs imperatively without re-rendering siblings", async () => {
    const ref = React.createRef<RoomVideoOverlayHandle>();
    let siblingRenders = 0;

    const Sibling = React.memo(function Sibling() {
      siblingRenders += 1;
      return null;
    });

    await renderWithServices(
      <>
        <Sibling />
        <RoomVideoOverlay ref={ref} />
      </>,
      makeServices(randomId("cid"), [], false),
    );

    const before = siblingRenders;
    await act(async () => {
      ref.current?.setState(true, 500);
      ref.current?.setState(true, 1000);
      ref.current?.setState(false, 0);
    });
    expect(siblingRenders).toBe(before);
  });
});
