import React from "react";
import { StyleSheet, type TextStyle, type ViewStyle } from "react-native";
import { fireEvent, render, screen, waitFor } from "@testing-library/react-native";

import MessageRequestsScreen from "@/app/message-requests";
import { GroupInviteBanner } from "@/components/chat/group-invite-banner";
import { MessageRequestView } from "@/components/chat/message-request-view";
import { mockAppServices, randomId, renderWithServices } from "./helpers";

type HostNode = {
  type: string;
  props: Record<string, unknown> & { testID?: string; style?: unknown };
  children: (HostNode | string)[] | null;
  parent: HostNode | null;
};

type Action = { button: string; label: string; text: string };

function flat(style: unknown): TextStyle & ViewStyle {
  return (StyleSheet.flatten(style as never) ?? {}) as TextStyle & ViewStyle;
}

function contains(node: HostNode, target: HostNode): boolean {
  for (let cursor: HostNode | null = target; cursor; cursor = cursor.parent) {
    if (cursor === node) return true;
  }
  return false;
}

const directActions: Action[] = [
  { button: "chat-request-accept-button", label: "chat-request-accept-button-label", text: "Accept" },
  { button: "chat-request-reject-button", label: "chat-request-reject-button-label", text: "Reject" },
  { button: "chat-request-block-button", label: "chat-request-block-button-label", text: "Block" },
];

const groupActions: Action[] = [
  { button: "group-invite-accept", label: "group-invite-accept-label", text: "Accept" },
  { button: "group-invite-leave", label: "group-invite-leave-label", text: "Leave" },
  { button: "group-invite-leave-block", label: "group-invite-leave-block-label", text: "Leave & block" },
];

function screenActions(senderKey: string): Action[] {
  return [
    ["accept", "Accept"],
    ["reject", "Reject"],
    ["block", "Block"],
  ].map(([action, text]) => ({
    button: `request-${action}-${senderKey}`,
    label: `request-${action}-label-${senderKey}`,
    text,
  }));
}

function expectAlignedActions(actions: Action[], fontSize: number) {
  for (const action of actions) {
    const button = screen.getByTestId(action.button) as unknown as HostNode;
    const label = screen.getByTestId(action.label) as unknown as HostNode;
    expect(contains(button, label)).toBe(true);
    expect(label).toHaveTextContent(action.text, { exact: true });

    const inner = label.parent;
    expect(inner).not.toBeNull();
    expect(inner).not.toBe(button);
    expect(contains(button, inner!)).toBe(true);
    expect(flat(inner!.props.style)).toEqual(
      expect.objectContaining({ alignItems: "center", justifyContent: "center" }),
    );

    expect(flat(button.props.style)).toEqual(
      expect.objectContaining({
        flex: 1,
        borderRadius: 12,
        minHeight: 44,
        paddingVertical: 11,
        borderWidth: 1,
        alignItems: "center",
        justifyContent: "center",
      }),
    );
    expect(label.props.numberOfLines).toBe(1);
    expect(flat(label.props.style)).toEqual(
      expect.objectContaining({
        fontSize,
        lineHeight: 18,
        fontWeight: "700",
        textAlign: "center",
        includeFontPadding: false,
      }),
    );
  }

  const accept = flat(
    (screen.getByTestId(actions[0].button) as unknown as HostNode).props.style,
  );
  expect(accept.backgroundColor).toBeTruthy();
  expect(accept.borderColor).toBe(accept.backgroundColor);
}

function expectGroupRow() {
  const row = screen.getByTestId("group-invite-actions") as unknown as HostNode;
  expect(flat(row.props.style)).toEqual(
    expect.objectContaining({ flexDirection: "row", flexWrap: "nowrap", gap: 8 }),
  );
  for (const action of groupActions) {
    const button = screen.getByTestId(action.button) as unknown as HostNode;
    expect(contains(row, button)).toBe(true);
    expect(screen.getByTestId(action.label).props.adjustsFontSizeToFit).toBe(true);
  }
}

function directProps() {
  return {
    contactName: randomId("sender"),
    pendingCount: 1 + Math.floor(Math.random() * 5),
    error: null,
    busy: null,
    canAccept: true,
    onAccept: jest.fn(),
    onReject: jest.fn(),
    onBlock: jest.fn(),
  };
}

function groupProps() {
  return {
    invitedByUserId: randomId("adder"),
    onAccept: jest.fn(),
    onLeave: jest.fn(),
    onLeaveAndBlock: jest.fn(),
  };
}

function requestFixture() {
  const now = Date.now();
  return {
    id: randomId("req"),
    serverEnvelopeId: randomId("env"),
    senderUserId: randomId("uid"),
    senderDeviceId: randomId("dev"),
    senderUsername: randomId("sender"),
    kind: "message_request" as const,
    messageType: 3,
    ciphertext: new Uint8Array([1, 2, 3]),
    errorClass: "message_request",
    errorName: "unknown_sender",
    createdAt: now,
    status: "pending" as const,
    updatedAt: now,
  };
}

describe("Request action button layout", () => {
  it("centers and unifies MessageRequestView actions and preserves their callbacks", async () => {
    const props = directProps();
    await render(<MessageRequestView {...props} />);

    expectAlignedActions(directActions, 14);
    for (const action of directActions) await fireEvent.press(screen.getByTestId(action.button));
    expect(props.onAccept).toHaveBeenCalledTimes(1);
    expect(props.onReject).toHaveBeenCalledTimes(1);
    expect(props.onBlock).toHaveBeenCalledTimes(1);
  });

  it("keeps busy MessageRequestView labels centered", async () => {
    await render(<MessageRequestView {...directProps()} busy="accept" />);
    expectAlignedActions(
      directActions.map((a, i) => (i === 0 ? { ...a, text: "Accepting..." } : a)),
      14,
    );
  });

  it("centers and unifies GroupInviteBanner actions on one row", async () => {
    const props = groupProps();
    await render(<GroupInviteBanner {...props} />);

    expectAlignedActions(groupActions, 13);
    expectGroupRow();
    for (const action of groupActions) await fireEvent.press(screen.getByTestId(action.button));
    expect(props.onAccept).toHaveBeenCalledTimes(1);
    expect(props.onLeave).toHaveBeenCalledTimes(1);
    expect(props.onLeaveAndBlock).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])(
    "centers and unifies MessageRequestsScreen actions (with group invite: %s)",
    async (withGroup) => {
      const requests = [requestFixture(), requestFixture()];
      const adder = randomId("adder");
      const group = {
        id: randomId("grp"),
        encryptedMetadata: null,
        createdByUserId: adder,
        createdAt: Date.now(),
        myRole: "member",
        lastMessagePreview: "",
        lastMessageAt: Date.now(),
        unreadCount: 0,
        inviteState: "pending",
        invitedByUserId: adder,
        title: randomId("group"),
      };
      const services = mockAppServices({
        syncService: {
          listMessageRequests: jest.fn(async () => requests),
          onMessageRequestsChanged: jest.fn(() => () => undefined),
          retryIdentityQuarantine: jest.fn(async () => undefined),
          stop: jest.fn(async () => undefined),
        } as never,
        groupStore: {
          listGroups: jest.fn(async () => (withGroup ? [group] : [])),
          getGroup: jest.fn(async () => (withGroup ? group : null)),
        } as never,
      });

      await renderWithServices(<MessageRequestsScreen />, services);

      for (const request of requests) {
        const key = `user:${request.senderUserId.toLowerCase()}`;
        await waitFor(() => {
          expect(screen.getByTestId(`message-request-row-${key}`)).toBeTruthy();
        });
        expectAlignedActions(screenActions(key), 14);
      }
      if (withGroup) {
        expectAlignedActions(groupActions, 13);
        expectGroupRow();
      } else {
        expect(screen.queryByTestId("group-invite-banner")).toBeNull();
      }
    },
  );
});
