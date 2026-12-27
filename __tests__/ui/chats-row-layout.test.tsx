import React from "react";
import { StyleSheet, Text, type TextStyle } from "react-native";
import { render, screen, waitFor } from "@testing-library/react-native";

import ChatsScreen from "@/app/(tabs)/chats";
import { ScalePressable } from "@/components/ui/scale-pressable";
import { mockAppServices, randomId, renderWithServices } from "./helpers";

type HostNode = {
  type: string;
  props: Record<string, unknown> & { testID?: string; style?: unknown };
  children: (HostNode | string)[] | null;
  parent: HostNode | null;
};

function flat(style: unknown): TextStyle {
  return (StyleSheet.flatten(style as never) ?? {}) as TextStyle;
}

function findNode(node: HostNode, pred: (n: HostNode) => boolean): HostNode | null {
  if (pred(node)) return node;
  for (const child of node.children ?? []) {
    if (typeof child === "string") continue;
    const hit = findNode(child, pred);
    if (hit) return hit;
  }
  return null;
}

function contains(node: HostNode, target: HostNode): boolean {
  return findNode(node, (n) => n === target) != null;
}

/** Nearest ancestor view that contains both the avatar and the chat body of a row. */
function rowContentContainer(index: number): HostNode {
  const avatar = screen.getByTestId(`chat-row-${index}-avatar`) as unknown as HostNode;
  const name = screen.getByTestId(`chat-row-${index}-name`) as unknown as HostNode;
  let cursor: HostNode | null = avatar.parent;
  while (cursor) {
    if (contains(cursor, name)) return cursor;
    cursor = cursor.parent;
  }
  throw new Error(`No common container for row ${index}`);
}

function chatBodyOf(index: number): HostNode {
  const name = screen.getByTestId(`chat-row-${index}-name`) as unknown as HostNode;
  // name -> nameRow -> topLine -> chatBody
  const body = name.parent?.parent?.parent;
  if (!body) throw new Error(`No chat body for row ${index}`);
  return body;
}

describe("ScalePressable contentStyle", () => {
  it("forwards contentStyle to the inner container that holds its children", async () => {
    await render(
      <ScalePressable testID="sp" contentStyle={{ flexDirection: "column", alignItems: "flex-start", gap: 8 }}>
        <Text testID="sp-child">child</Text>
      </ScalePressable>,
    );
    const child = screen.getByTestId("sp-child") as unknown as HostNode;
    const inner = child.parent as HostNode;
    const style = flat(inner.props.style);
    expect(style.width).toBe("100%");
    expect(style.flexDirection).toBe("column");
    expect(style.alignItems).toBe("flex-start");
    expect(style.gap).toBe(8);
  });

  it("keeps the inner container unchanged when contentStyle is not passed", async () => {
    await render(
      <ScalePressable testID="sp-default" style={{ flexDirection: "row" }}>
        <Text testID="sp-default-child">child</Text>
      </ScalePressable>,
    );
    const child = screen.getByTestId("sp-default-child") as unknown as HostNode;
    const style = flat((child.parent as HostNode).props.style);
    expect(style.width).toBe("100%");
    expect(style.flexDirection).toBeUndefined();
    expect(style.alignItems).toBeUndefined();
    expect(style.gap).toBeUndefined();
  });
});

describe("ChatsScreen row layout: avatar stacked above name and preview", () => {
  it("stacks the avatar above the text block on one left axis for 1:1, group, request, and group-invite rows", async () => {
    const dmPeer = `dm_${randomId("p")}`;
    const dmPreview = `preview_${randomId("m")}`;
    const groupId = randomId("grp");
    const groupTitle = `Group ${randomId("g")}`;
    const stranger = `stranger_${randomId("s")}`;
    const inviteId = randomId("inv");
    const inviteTitle = `Invite ${randomId("i")}`;
    const now = Date.now();

    const services = mockAppServices({
      conversationStore: {
        listAll: jest.fn(async () => [
          {
            id: randomId("chat"),
            peerUserId: randomId("uid"),
            peerUsername: dmPeer,
            peerDeviceId: randomId("dev"),
            lastMessagePreview: dmPreview,
            lastMessageAt: now - 1000,
            unreadCount: 1,
          },
        ]),
      } as never,
      groupsApi: {
        listMine: jest.fn(async () => ({
          items: [
            {
              id: groupId,
              encryptedMetadataBase64: null,
              createdByUserId: randomId("uid"),
              createdAt: new Date(now - 2000).toISOString(),
              lastActivityAt: new Date(now - 2000).toISOString(),
              memberCount: 3,
              myRole: "member",
            },
          ],
          nextCursor: null,
        })),
      } as never,
      groupStore: {
        listGroups: jest.fn(async () => [
          {
            id: groupId,
            encryptedMetadata: null,
            createdByUserId: randomId("uid"),
            createdAt: now - 2000,
            myRole: "member",
            lastMessagePreview: "",
            lastMessageAt: now - 2000,
            unreadCount: 0,
            inviteState: "accepted",
            title: groupTitle,
          },
          {
            id: inviteId,
            encryptedMetadata: null,
            createdByUserId: randomId("uid"),
            createdAt: now - 3000,
            myRole: "member",
            lastMessagePreview: "",
            lastMessageAt: now - 3000,
            unreadCount: 0,
            inviteState: "pending",
            invitedByUserId: randomId("uid"),
            title: inviteTitle,
          },
        ]),
      } as never,
      syncService: {
        listMessageRequests: jest.fn(async () => [
          {
            id: randomId("q"),
            serverEnvelopeId: randomId("e"),
            senderUserId: randomId("uid"),
            senderDeviceId: randomId("dev"),
            senderUsername: stranger,
            kind: "message_request",
            messageType: 3,
            ciphertext: new Uint8Array([1]),
            errorClass: "message_request",
            errorName: "unknown_sender",
            createdAt: now - 4000,
            status: "pending",
            updatedAt: now - 4000,
          },
        ]),
        onMessageRequestsChanged: jest.fn(() => () => undefined),
      } as never,
    });

    await renderWithServices(<ChatsScreen />, services);
    await waitFor(() => {
      expect(screen.getByText(dmPeer)).toBeTruthy();
      expect(screen.getByText(groupTitle)).toBeTruthy();
      expect(screen.getByText(stranger)).toBeTruthy();
      expect(screen.getByText(inviteTitle)).toBeTruthy();
    });

    const expectedTitles = [dmPeer, groupTitle, stranger, inviteTitle];
    const seen: string[] = [];
    for (let index = 0; index < expectedTitles.length; index++) {
      const name = screen.getByTestId(`chat-row-${index}-name`);
      seen.push(String(name.props.children));

      const container = flat(rowContentContainer(index).props.style);
      expect(container.flexDirection).toBe("column");
      expect(container.alignItems).toBe("flex-start");
      expect(container.gap).toBe(8);

      // Avatar comes before the text block inside that container.
      const kids = (rowContentContainer(index).children ?? []).filter(
        (c): c is HostNode => typeof c !== "string",
      );
      const avatar = screen.getByTestId(`chat-row-${index}-avatar`) as unknown as HostNode;
      expect(kids.indexOf(avatar)).toBe(0);
      expect(kids.indexOf(chatBodyOf(index))).toBe(1);

      const body = flat(chatBodyOf(index).props.style);
      expect(body.width).toBe("100%");
      expect(body.flex).toBeUndefined();

      expect(flat(name.props.style).textAlign).toBe("left");
      const preview = screen.getByTestId(`chat-row-${index}-preview`);
      expect(flat(preview.props.style).textAlign).toBe("left");

      const avatarNode = screen.getByTestId(`chat-row-${index}-avatar`);
      const letter = (avatarNode.children as unknown as HostNode[])[0];
      const letterStyle = flat(letter.props.style);
      expect(letterStyle.includeFontPadding).toBe(false);
      expect(letterStyle.lineHeight).toBe(22);
    }
    expect(seen.sort()).toEqual([...expectedTitles].sort());
  });
});
