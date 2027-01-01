import React from "react";
import { View } from "react-native";
import { fireEvent, screen, userEvent, waitFor } from "@testing-library/react-native";

import GroupRoomScreen from "@/app/GroupRoom";
import { mockAppServices, randomId, renderWithServices } from "./helpers";

const expoRouter = jest.requireMock("expo-router") as {
  useLocalSearchParams: jest.Mock;
};

function baseVoiceMocks(groupId: string) {
  const sendGroupOutgoing = jest.fn(async () => undefined);
  const sendGroupOutgoingMedia = jest.fn(async () => undefined);
  const sendReaction = jest.fn(async () => undefined);
  const userId = randomId("u");
  const msgId = randomId("msg");
  const envelopeId = randomId("env");
  return {
    sendGroupOutgoing,
    sendGroupOutgoingMedia,
    sendReaction,
    userId,
    msgId,
    envelopeId,
    services: mockAppServices({
      messageStore: {
        listByConversation: jest.fn(async () => [
          {
            id: msgId,
            clientId: randomId("c"),
            conversationId: groupId,
            direction: "incoming",
            kind: "text",
            plaintext: "hello-group",
            status: "delivered",
            senderDeviceId: "dev",
            senderUserId: randomId("peer"),
            serverEnvelopeId: envelopeId,
            createdAt: Date.now(),
          },
        ]),
      } as never,
      syncService: {
        sendGroupOutgoing,
        sendGroupOutgoingMedia,
        sendReaction,
        getGroupReceiptAggregate: jest.fn(async () => null),
        markGroupMessagesRead: jest.fn(async () => undefined),
        setReactionAppliedHandler: jest.fn(),
      } as never,
      identityStore: {
        getLocalIdentity: jest.fn(async () => ({
          userId,
          deviceId: randomId("d"),
        })),
      } as never,
      groupStore: {
        getGroup: jest.fn(async () => ({ id: groupId })),
        touchPreview: jest.fn(async () => undefined),
        listMembers: jest.fn(async () => []),
      } as never,
      reactionStore: {
        listForConversation: jest.fn(async () => new Map()),
        userHasReaction: jest.fn(async () => false),
        apply: jest.fn(async (_mid: string, emoji: string, uid: string) => [
          { emoji, users: [uid], count: 1 },
        ]),
      } as never,
    }),
  };
}

describe("GroupRoomScreen", () => {
  beforeEach(() => {
    jest.spyOn(View.prototype, "measureInWindow").mockImplementation(function (cb: unknown) {
      (cb as (x: number, y: number, w: number, h: number) => void)(12, 80, 160, 40);
    });
  });

  it("sends text via syncService.sendGroupOutgoing when composer has text", async () => {
    const groupId = randomId("gid");
    const text = `hello_${randomId("m")}`;
    expoRouter.useLocalSearchParams.mockReturnValue({
      id: groupId,
      name: "Test Group",
    });

    // Like the real SyncService: the send stores the pending row and emits a message change for
    // the group; the open screen reloads on that event (no reload call of its own after send).
    const changeListeners = new Set<(ids: string[] | null) => void>();
    const sendGroupOutgoing = jest.fn(async (gid: string) => {
      for (const l of changeListeners) l([gid]);
    });
    const listByConversation = jest
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          id: randomId("msg"),
          clientId: randomId("c"),
          conversationId: groupId,
          direction: "outgoing",
          kind: "text",
          plaintext: text,
          status: "sent",
          senderDeviceId: "dev",
          createdAt: Date.now(),
        },
      ]);

    const services = mockAppServices({
      messageStore: { listByConversation } as never,
      syncService: {
        sendGroupOutgoing,
        sendGroupOutgoingMedia: jest.fn(async () => undefined),
        sendReaction: jest.fn(async () => undefined),
        getGroupReceiptAggregate: jest.fn(async () => null),
        markGroupMessagesRead: jest.fn(async () => undefined),
        setReactionAppliedHandler: jest.fn(),
        onMessagesChanged: (l: (ids: string[] | null) => void) => {
          changeListeners.add(l);
          return () => changeListeners.delete(l);
        },
      } as never,
      identityStore: {
        getLocalIdentity: jest.fn(async () => ({
          userId: randomId("u"),
          deviceId: randomId("d"),
        })),
      } as never,
      groupStore: {
        getGroup: jest.fn(async () => ({ id: groupId })),
        touchPreview: jest.fn(async () => undefined),
        listMembers: jest.fn(async () => []),
      } as never,
    });

    const user = userEvent.setup();
    await renderWithServices(<GroupRoomScreen />, services);

    await waitFor(() => {
      expect(screen.getByTestId("group-composer-input")).toBeTruthy();
    });

    await user.type(screen.getByTestId("group-composer-input"), text);
    await waitFor(() => {
      expect(screen.getByLabelText("Send message")).toBeTruthy();
    });
    await user.press(screen.getByLabelText("Send message"));

    await waitFor(() => {
      expect(sendGroupOutgoing).toHaveBeenCalledWith(groupId, text);
    });
    await waitFor(() => {
      expect(screen.getByText(text)).toBeTruthy();
    });
  });

  it("empty composer defaults to video and switches to voice (hold-to-record controls)", async () => {
    const groupId = randomId("gid");
    expoRouter.useLocalSearchParams.mockReturnValue({
      id: groupId,
      name: "Voice",
    });
    const { services } = baseVoiceMocks(groupId);
    await renderWithServices(<GroupRoomScreen />, services);
    await waitFor(() => {
      expect(screen.getByTestId("group-voice-controls")).toBeTruthy();
    });
    // GC-15: the empty composer starts on video; switching goes to voice.
    expect(screen.queryByTestId("group-composer-send")).toBeNull();
    await fireEvent(screen.getByLabelText("Hold to record video message"), "accessibilityAction", {
      nativeEvent: { actionName: "activate" },
    });
    await waitFor(() => {
      expect(screen.getByTestId("group-voice-controls")).toBeTruthy();
    });
    expect(
      screen.getByLabelText("Hold to record voice message"),
    ).toBeTruthy();
  });

  it("shows aggregated group receipt label and info list", async () => {
    const groupId = randomId("gid");
    const msgId = randomId("msg");
    const clientId = randomId("c");
    const bob = randomId("bob");
    expoRouter.useLocalSearchParams.mockReturnValue({
      id: groupId,
      name: "Receipts",
    });

    const getGroupReceiptAggregate = jest.fn(async () => ({
      deliveredUserIds: [bob],
      readUserIds: [bob],
      deliveredDeviceCount: 1,
      readDeviceCount: 1,
    }));

    const services = mockAppServices({
      messageStore: {
        listByConversation: jest.fn(async () => [
          {
            id: msgId,
            clientId,
            conversationId: groupId,
            direction: "outgoing",
            kind: "text",
            plaintext: "hi",
            status: "delivered",
            senderDeviceId: "dev",
            createdAt: Date.now(),
          },
        ]),
      } as never,
      syncService: {
        sendGroupOutgoing: jest.fn(),
        sendGroupOutgoingMedia: jest.fn(),
        sendReaction: jest.fn(),
        getGroupReceiptAggregate,
        markGroupMessagesRead: jest.fn(async () => undefined),
        setReactionAppliedHandler: jest.fn(),
      } as never,
      identityStore: {
        getLocalIdentity: jest.fn(async () => ({
          userId: randomId("u"),
          deviceId: randomId("d"),
        })),
      } as never,
      groupStore: {
        getGroup: jest.fn(async () => ({ id: groupId })),
        touchPreview: jest.fn(async () => undefined),
        listMembers: jest.fn(async () => [
          { userId: bob, username: "bob", role: "member", leftAt: null },
        ]),
      } as never,
    });

    const user = userEvent.setup();
    await renderWithServices(<GroupRoomScreen />, services);

    await waitFor(() => {
      expect(getGroupReceiptAggregate).toHaveBeenCalled();
    });
    // Hidden by default: no receipt line and no reserved space.
    expect(screen.queryByTestId(`group-receipt-${msgId}`)).toBeNull();
    // Still available to screen readers through the bubble label.
    await waitFor(() => {
      expect(screen.getByLabelText(/^hi\. .*Delivered to all/)).toBeTruthy();
    });

    await user.press(screen.getByText("hi"));
    await waitFor(() => {
      expect(screen.getByTestId(`group-receipt-${msgId}`)).toBeTruthy();
    });
    expect(screen.getByText(/Delivered to all/)).toBeTruthy();

    // Second tap hides it again.
    await user.press(screen.getByText("hi"));
    await waitFor(() => {
      expect(screen.queryByTestId(`group-receipt-${msgId}`)).toBeNull();
    });

    await user.press(screen.getByText("hi"));
    await waitFor(() => {
      expect(screen.getByTestId(`group-receipt-${msgId}`)).toBeTruthy();
    });

    await user.press(screen.getByTestId(`group-receipt-${msgId}`));
    await waitFor(() => {
      expect(screen.getByTestId(`group-receipt-info-${msgId}`)).toBeTruthy();
    });
    expect(screen.getByText(/Read: bob/)).toBeTruthy();
  });

  it("opens ReactionPicker on long-press and sends group reaction", async () => {
    const groupId = randomId("gid");
    expoRouter.useLocalSearchParams.mockReturnValue({
      id: groupId,
      name: "React",
    });
    const { services, sendReaction, msgId, envelopeId, userId } =
      baseVoiceMocks(groupId);

    await renderWithServices(<GroupRoomScreen />, services);

    await waitFor(() => {
      expect(screen.getByText("hello-group")).toBeTruthy();
    });

    await fireEvent(screen.getByText("hello-group"), "onLongPress");

    await waitFor(() => {
      expect(screen.getByText("👍")).toBeTruthy();
    });
    await fireEvent.press(screen.getByText("👍"));

    await waitFor(() => {
      expect(sendReaction).toHaveBeenCalledWith(
        expect.objectContaining({
          conversationId: groupId,
          targetServerEnvelopeId: envelopeId,
          emoji: "👍",
          op: "add",
          groupId,
        }),
      );
    });
    void userId;
    void msgId;
  });

  it("toggles an existing reaction chip via onReactionPress", async () => {
    const groupId = randomId("gid");
    expoRouter.useLocalSearchParams.mockReturnValue({
      id: groupId,
      name: "Toggle",
    });
    const { services, sendReaction, msgId, envelopeId, userId } =
      baseVoiceMocks(groupId);

    const map = new Map([
      [msgId, [{ emoji: "❤️", users: [userId], count: 1 }]],
    ]);
    const rs = services.reactionStore as unknown as {
      listForConversation: jest.Mock;
      userHasReaction: jest.Mock;
      apply: jest.Mock;
    };
    rs.listForConversation.mockResolvedValue(map);
    rs.userHasReaction.mockResolvedValue(true);
    rs.apply.mockResolvedValue([]);

    const user = userEvent.setup();
    await renderWithServices(<GroupRoomScreen />, services);

    await waitFor(() => {
      expect(screen.getByText("❤️")).toBeTruthy();
    });
    await user.press(screen.getByText("❤️"));

    await waitFor(() => {
      expect(sendReaction).toHaveBeenCalledWith(
        expect.objectContaining({
          conversationId: groupId,
          targetServerEnvelopeId: envelopeId,
          emoji: "❤️",
          op: "remove",
          groupId,
        }),
      );
    });
  });
});

  it("enforces message length limit on the composer input", async () => {
    const groupId = randomId("gid");
    expoRouter.useLocalSearchParams.mockReturnValue({
      id: groupId,
      name: "Limit",
    });
    const { services } = baseVoiceMocks(groupId);
    await renderWithServices(<GroupRoomScreen />, services);
    await waitFor(() => {
      expect(screen.getByTestId("group-composer-input")).toBeTruthy();
    });
    const input = screen.getByTestId("group-composer-input");
    expect(input.props.maxLength).toBeGreaterThan(0);
  });

  it("shows dismissible composer error via ErrorHandlerButton", async () => {
    const groupId = randomId("gid");
    expoRouter.useLocalSearchParams.mockReturnValue({
      id: groupId,
      name: "Err",
    });
    const sendGroupOutgoing = jest.fn(async () => {
      throw new Error("boom-send");
    });
    const { services } = baseVoiceMocks(groupId);
    (services.syncService as unknown as { sendGroupOutgoing: jest.Mock }).sendGroupOutgoing =
      sendGroupOutgoing;
    const user = userEvent.setup();
    await renderWithServices(<GroupRoomScreen />, services);
    await waitFor(() => {
      expect(screen.getByTestId("group-composer-input")).toBeTruthy();
    });
    await user.type(screen.getByTestId("group-composer-input"), "x");
    await waitFor(() => {
      expect(screen.getByTestId("group-composer-send")).toBeTruthy();
    });
    await user.press(screen.getByLabelText("Send message"));
    await waitFor(() => {
      expect(screen.getByText("Failed to send message.")).toBeTruthy();
    });
  });

  it("renders downloadable media transfer card for inbound voice without uri", async () => {
    const groupId = randomId("gid");
    const msgId = randomId("msg");
    const attId = randomId("att");
    expoRouter.useLocalSearchParams.mockReturnValue({
      id: groupId,
      name: "Media",
    });
    const downloadAttachment = jest.fn(async () => undefined);
    const services = mockAppServices({
      messageStore: {
        listByConversation: jest.fn(async () => [
          {
            id: msgId,
            clientId: randomId("c"),
            conversationId: groupId,
            direction: "incoming",
            kind: "voice",
            plaintext: "",
            status: "delivered",
            senderDeviceId: "dev",
            senderUserId: randomId("peer"),
            serverEnvelopeId: randomId("env"),
            attachmentId: attId,
            createdAt: Date.now(),
          },
        ]),
      } as never,
      attachmentStore: {
        get: jest.fn(async () => ({
          attachmentId: attId,
          messageId: msgId,
          kind: "voice",
          mimeType: "audio/mp4",
          durationMs: 1500,
          transferState: "pending",
          localUri: undefined,
        })),
      } as never,
      mediaTransfer: { downloadAttachment } as never,
      syncService: {
        sendGroupOutgoing: jest.fn(),
        sendGroupOutgoingMedia: jest.fn(),
        sendReaction: jest.fn(),
        getGroupReceiptAggregate: jest.fn(async () => null),
        markGroupMessagesRead: jest.fn(async () => undefined),
        setReactionAppliedHandler: jest.fn(),
      } as never,
      identityStore: {
        getLocalIdentity: jest.fn(async () => ({
          userId: randomId("u"),
          deviceId: randomId("d"),
        })),
      } as never,
      groupStore: {
        getGroup: jest.fn(async () => ({ id: groupId })),
        touchPreview: jest.fn(),
        listMembers: jest.fn(async () => []),
      } as never,
      draftStore: {
        get: jest.fn(async () => ""),
        set: jest.fn(async () => undefined),
        clear: jest.fn(async () => undefined),
      } as never,
    });

    const user = userEvent.setup();
    await renderWithServices(<GroupRoomScreen />, services);
    await waitFor(() => {
      expect(screen.getByTestId(`media-transfer-${msgId}`)).toBeTruthy();
    });
    await user.press(screen.getByTestId(`media-transfer-${msgId}`));
    await waitFor(() => {
      expect(downloadAttachment).toHaveBeenCalledWith(attId);
    });
  });

