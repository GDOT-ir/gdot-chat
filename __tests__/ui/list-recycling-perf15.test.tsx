import fs from "node:fs";
import path from "node:path";

import React from "react";
import { fireEvent, screen, userEvent, waitFor } from "@testing-library/react-native";

import ChatRoomScreen from "@/app/ChatRoom";
import GroupRoomScreen from "@/app/GroupRoom";
import ChatsScreen from "@/app/(tabs)/chats";
import ContactsTabScreen from "@/app/(tabs)/contacts";
import { getChatRowItemType, getMessageItemType } from "@/lib/ui/list-item-types";
import { mockAppServices, randomId, renderWithServices } from "./helpers";

const expoRouter = jest.requireMock("expo-router") as {
  useLocalSearchParams: jest.Mock;
  useRouter: () => { push: jest.Mock };
};

type ListProps = {
  data?: readonly unknown[];
  getItemType?: (item: unknown, index: number) => string | number | undefined;
  drawDistance?: number;
  onEndReached?: () => void;
  testID?: string;
};

/** The Jest mock renders FlashList as a FlatList, forwarding every prop (incl. getItemType). */
function listProps(testID: string): ListProps {
  return screen.getByTestId(testID).props as ListProps;
}

type HostNode = { type: unknown; props: ListProps };

/**
 * Jest renders the mocked FlashList as a FlatList host and drops composite components, so the
 * host tree cannot tell FlashList from FlatList. Instead: locate list hosts by their props and
 * assert from the screen source that the list element is <FlashList> and FlatList is not imported.
 */
function listHosts(pred: (p: ListProps) => boolean): HostNode[] {
  return screen.container.queryAll(
    (i) => Array.isArray(i.props?.data) && pred(i.props as ListProps),
  ) as unknown as HostNode[];
}

function source(rel: string): string {
  return fs.readFileSync(path.join(process.cwd(), rel), "utf8");
}

function expectFlashListOnly(rel: string) {
  const src = source(rel);
  expect(src).toMatch(/from "@shopify\/flash-list"/);
  expect(src).toMatch(/<FlashList\b/);
  expect(src).not.toMatch(/\bFlatList\b/);
}

type LocalRow = Record<string, unknown>;

function localMsg(
  conversationId: string,
  kind: string,
  over: LocalRow = {},
): LocalRow {
  const id = randomId("msg");
  return {
    id,
    clientId: `c_${id}`,
    conversationId,
    direction: "incoming",
    kind,
    plaintext: kind === "text" || kind === "system" ? `text_${id}` : "",
    status: "delivered",
    senderDeviceId: randomId("dev"),
    senderUserId: randomId("peer"),
    createdAt: Date.now() - Math.floor(Math.random() * 1000),
    ...(kind !== "text" && kind !== "system" ? { attachmentId: randomId("att") } : {}),
    ...over,
  };
}

function mixedMessages(conversationId: string, group: boolean): LocalRow[] {
  return [
    localMsg(conversationId, "text"),
    localMsg(conversationId, "system", group ? { senderDeviceId: "system" } : {}),
    localMsg(conversationId, "voice"),
    localMsg(conversationId, "image"),
    localMsg(conversationId, "video"),
    localMsg(conversationId, "file"),
    localMsg(conversationId, "text", { direction: "outgoing" }),
  ];
}

function roomServices(conversationId: string, rows: LocalRow[], group: boolean) {
  return mockAppServices({
    messageStore: { listByConversation: jest.fn(async () => rows) } as never,
    attachmentStore: {
      get: jest.fn(async () => null),
      getMany: jest.fn(async () => new Map()),
      listByConversation: jest.fn(async () => []),
    } as never,
    conversationStore: {
      getById: jest.fn(async () => ({
        id: conversationId,
        peerUserId: randomId("peer"),
        peerDeviceId: randomId("dev"),
        peerUsername: "peer",
      })),
      listAll: jest.fn(async () => []),
    } as never,
    ...(group
      ? {
          groupStore: {
            getGroup: jest.fn(async () => ({ id: conversationId, title: "G" })),
            touchPreview: jest.fn(async () => undefined),
            listMembers: jest.fn(async () => []),
          } as never,
        }
      : {}),
  });
}

describe("PERF-15 FlashList recycling: message rooms", () => {
  const rooms = [
    { name: "ChatRoom", Screen: ChatRoomScreen, listId: "chat-message-list", group: false },
    { name: "GroupRoom", Screen: GroupRoomScreen, listId: "group-message-list", group: true },
  ] as const;

  for (const room of rooms) {
    it(`${room.name} passes the shared getMessageItemType to FlashList`, async () => {
      const id = randomId(room.group ? "gid" : "cid");
      expoRouter.useLocalSearchParams.mockReturnValue({ id, name: "Room" });
      await renderWithServices(
        <room.Screen />,
        roomServices(id, mixedMessages(id, room.group), room.group),
      );
      await waitFor(() => {
        expect(screen.getByTestId(room.listId)).toBeTruthy();
        expect((listProps(room.listId).data ?? []).length).toBe(7);
      });
      const props = listProps(room.listId);
      expect(props.getItemType).toBe(getMessageItemType);
      expect(props.drawDistance).toBe(280);
      expect(listHosts((p) => p.testID === room.listId)).toHaveLength(1);
      expectFlashListOnly(room.group ? "app/GroupRoom.tsx" : "app/ChatRoom.tsx");
    });

    it(`${room.name} classifies mixed text/system/voice/image/video/file rows into distinct types`, async () => {
      const id = randomId(room.group ? "gid" : "cid");
      expoRouter.useLocalSearchParams.mockReturnValue({ id, name: "Room" });
      await renderWithServices(
        <room.Screen />,
        roomServices(id, mixedMessages(id, room.group), room.group),
      );
      await waitFor(() => {
        expect((listProps(room.listId).data ?? []).length).toBe(7);
      });
      const props = listProps(room.listId);
      const types = (props.data ?? []).map((item, index) => props.getItemType!(item, index));
      expect(new Set(types)).toEqual(
        new Set(["text", "system", "voice", "image", "video", "file"]),
      );
      expect(types.filter((t) => t === "text")).toHaveLength(2);
      expect(types.filter((t) => t === "system")).toHaveLength(1);
    });
  }

  it("ChatRoom and GroupRoom use the identical getItemType function (1:1 / group parity)", async () => {
    const chatId = randomId("cid");
    expoRouter.useLocalSearchParams.mockReturnValue({ id: chatId, name: "Peer" });
    const chat = await renderWithServices(
      <ChatRoomScreen />,
      roomServices(chatId, mixedMessages(chatId, false), false),
    );
    await waitFor(() => expect(screen.getByTestId("chat-message-list")).toBeTruthy());
    const chatFn = listProps("chat-message-list").getItemType;
    await chat.unmount();

    const groupId = randomId("gid");
    expoRouter.useLocalSearchParams.mockReturnValue({ id: groupId, name: "G" });
    await renderWithServices(
      <GroupRoomScreen />,
      roomServices(groupId, mixedMessages(groupId, true), true),
    );
    await waitFor(() => expect(screen.getByTestId("group-message-list")).toBeTruthy());
    expect(listProps("group-message-list").getItemType).toBe(chatFn);
  });
});

function conversation(name: string, at: number) {
  return {
    id: randomId("chat"),
    peerUserId: randomId("uid"),
    peerUsername: name,
    peerDeviceId: randomId("dev"),
    lastMessagePreview: `preview_${name}`,
    lastMessageAt: at,
    unreadCount: 0,
  };
}

function group(at: string) {
  return {
    id: randomId("g"),
    encryptedMetadataBase64: null,
    createdByUserId: randomId("u"),
    createdAt: at,
    memberCount: 2,
    myRole: "member",
  };
}

function request(name: string, at: number) {
  return {
    id: randomId("q"),
    serverEnvelopeId: randomId("e"),
    senderUserId: randomId("uid"),
    senderDeviceId: randomId("dev"),
    senderUsername: name,
    kind: "message_request" as const,
    messageType: 3,
    ciphertext: new Uint8Array([1]),
    errorClass: "message_request",
    errorName: "unknown_sender",
    createdAt: at,
    status: "pending" as const,
    updatedAt: at,
  };
}

describe("PERF-15 FlashList migration: Chats tab", () => {
  it("renders merged group / dm / request rows through FlashList with getItemType by kind", async () => {
    const peer = `friend_${randomId("f")}`;
    const stranger = `stranger_${randomId("s")}`;
    const g = group("2026-11-04T12:00:00Z");
    const services = mockAppServices({
      conversationStore: { listAll: jest.fn(async () => [conversation(peer, 4000)]) } as never,
      groupsApi: {
        listMine: jest.fn(async () => ({ items: [g], nextCursor: null })),
      } as never,
      syncService: {
        listMessageRequests: jest.fn(async () => [request(stranger, 6000)]),
        onMessageRequestsChanged: jest.fn(() => () => undefined),
      } as never,
    });

    await renderWithServices(<ChatsScreen />, services);
    await waitFor(() => {
      expect(screen.getByText(peer)).toBeTruthy();
      expect(screen.getByText(stranger)).toBeTruthy();
      expect(screen.getByText(`Group ${g.id.slice(0, 8)}`)).toBeTruthy();
    });

    const lists = listHosts(() => true);
    expect(lists).toHaveLength(1);
    expectFlashListOnly("app/(tabs)/chats.tsx");

    const props = lists[0]!.props;
    expect(props.getItemType).toBe(getChatRowItemType);
    expect(props.drawDistance).toBe(280);
    expect(typeof props.onEndReached).toBe("function");
    const kinds = (props.data ?? []).map((row, i) => props.getItemType!(row, i));
    expect(new Set(kinds)).toEqual(new Set(["group", "dm", "request"]));

    // Existing row rendering is preserved (testIDs and request badge).
    expect(screen.getByTestId("chat-row-0")).toBeTruthy();
    expect(screen.getByTestId("chat-row-2")).toBeTruthy();
    expect(screen.getByText("Request")).toBeTruthy();
  });

  it("keeps row press navigation working after the FlashList migration", async () => {
    const peer = `friend_${randomId("f")}`;
    const conv = conversation(peer, 4000);
    const services = mockAppServices({
      conversationStore: { listAll: jest.fn(async () => [conv]) } as never,
    });
    const user = userEvent.setup();
    await renderWithServices(<ChatsScreen />, services);
    await waitFor(() => expect(screen.getByText(peer)).toBeTruthy());
    await user.press(screen.getByTestId("chat-row-0"));
    expect(expoRouter.useRouter().push).toHaveBeenCalledWith({
      pathname: "/ChatRoom",
      params: { id: conv.id, name: peer },
    });
  });

  it("still paginates groups through onEndReached", async () => {
    const g1 = group("2026-11-04T12:00:00Z");
    const g2 = group("2026-11-01T12:00:00Z");
    const listMine = jest
      .fn()
      .mockResolvedValueOnce({ items: [g1], nextCursor: "cursor-1" })
      .mockResolvedValueOnce({ items: [g2], nextCursor: null });
    const services = mockAppServices({
      groupsApi: { listMine } as never,
      conversationStore: { listAll: jest.fn(async () => []) } as never,
    });
    await renderWithServices(<ChatsScreen />, services);
    await waitFor(() => expect(screen.getByText(`Group ${g1.id.slice(0, 8)}`)).toBeTruthy());
    const list = listHosts((p) => typeof p.onEndReached === "function")[0]!;
    expectFlashListOnly("app/(tabs)/chats.tsx");
    await fireEvent(list as never, "onEndReached");
    await waitFor(() =>
      expect(listMine).toHaveBeenCalledWith({ limit: 50, after: "cursor-1" }),
    );
    await waitFor(() => expect(screen.getByText(`Group ${g2.id.slice(0, 8)}`)).toBeTruthy());
  });

  it("keeps the empty state", async () => {
    const services = mockAppServices({
      conversationStore: { listAll: jest.fn(async () => []) } as never,
      groupsApi: { listMine: jest.fn(async () => ({ items: [], nextCursor: null })) } as never,
    });
    await renderWithServices(<ChatsScreen />, services);
    await waitFor(() => expect(screen.getByText("No chats yet")).toBeTruthy());
    expect(listHosts(() => true)).toHaveLength(1);
    expectFlashListOnly("app/(tabs)/chats.tsx");
  });
});

describe("PERF-15 FlashList migration: Contacts tab", () => {
  it("renders contacts through FlashList and preserves rows", async () => {
    const a = `alice_${randomId("a")}`;
    const b = `bob_${randomId("b")}`;
    const services = mockAppServices({
      conversationStore: {
        listAll: jest.fn(async () => [conversation(a, 2000), conversation(b, 1000)]),
      } as never,
    });
    await renderWithServices(<ContactsTabScreen />, services);
    await waitFor(() => {
      expect(screen.getByText(a)).toBeTruthy();
      expect(screen.getByText(b)).toBeTruthy();
    });
    const lists = listHosts(() => true);
    expect(lists).toHaveLength(1);
    expectFlashListOnly("app/(tabs)/contacts.tsx");
    expect(lists[0]!.props.drawDistance).toBe(280);
    expect(lists[0]!.props.data).toHaveLength(2);
  });

  it("filters contacts by search and keeps the no-match empty state", async () => {
    const keep = `keep_${randomId("k")}`;
    const drop = `drop_${randomId("d")}`;
    const services = mockAppServices({
      conversationStore: {
        listAll: jest.fn(async () => [conversation(keep, 2000), conversation(drop, 1000)]),
      } as never,
    });
    const user = userEvent.setup();
    await renderWithServices(<ContactsTabScreen />, services);
    await waitFor(() => expect(screen.getByText(keep)).toBeTruthy());
    await user.type(screen.getByPlaceholderText(/search/i), keep);
    await waitFor(() => {
      expect(screen.getByText(keep)).toBeTruthy();
      expect(screen.queryByText(drop)).toBeNull();
    });
    await user.clear(screen.getByPlaceholderText(/search/i));
    await user.type(screen.getByPlaceholderText(/search/i), `zzz_${randomId("z")}`);
    await waitFor(() => expect(screen.getByText("No matching contacts")).toBeTruthy());
  });

  it("keeps the empty contacts state", async () => {
    const services = mockAppServices({
      conversationStore: { listAll: jest.fn(async () => []) } as never,
    });
    await renderWithServices(<ContactsTabScreen />, services);
    await waitFor(() => expect(screen.getByText("No contacts yet")).toBeTruthy());
    expect(listHosts(() => true)).toHaveLength(1);
    expectFlashListOnly("app/(tabs)/chats.tsx");
  });
});
