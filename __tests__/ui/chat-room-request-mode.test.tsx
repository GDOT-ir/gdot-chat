import React from "react";
import { screen, userEvent, waitFor } from "@testing-library/react-native";

import ChatRoomScreen from "@/app/ChatRoom";
import { mockAppServices, randomId, renderWithServices } from "./helpers";

const expoRouter = jest.requireMock("expo-router") as {
  useLocalSearchParams: jest.Mock;
  useRouter: () => { push: jest.Mock; back: jest.Mock };
};

function makePending(uid: string, dev: string, username: string) {
  return [
    {
      id: randomId("q"),
      serverEnvelopeId: randomId("e"),
      senderUserId: uid,
      senderDeviceId: dev,
      senderUsername: username,
      kind: "message_request" as const,
      messageType: 3,
      ciphertext: new Uint8Array([1]),
      errorClass: "message_request",
      errorName: "unknown_sender",
      createdAt: 1000,
      status: "pending" as const,
      updatedAt: 1000,
    },
  ];
}

describe("ChatRoomScreen request mode (N4-13 / FEAT-07)", () => {
  it("shows privacy card, hides composer, and transitions into live chat on Accept", async () => {
    const uid = randomId("uid");
    const dev = randomId("dev");
    const username = `stranger_${randomId("a")}`;
    const newChatId = randomId("chat");
    const pending = makePending(uid, dev, username);

    expoRouter.useLocalSearchParams.mockReturnValue({
      id: "",
      name: username,
      requestSenderKey: `user:${uid.toLowerCase()}`,
      requestUsername: username,
      requestUserId: uid,
      requestDeviceId: dev,
    });

    const acceptMessageRequestsFromSender = jest.fn(async () => ({
      id: newChatId,
      peerUserId: uid,
      peerUsername: username,
      peerDeviceId: dev,
      lastMessagePreview: "decrypted hello",
      lastMessageAt: 1000,
      unreadCount: 1,
    }));

    const services = mockAppServices({
      conversationStore: {
        getById: jest.fn(async (cid: string) =>
          cid === newChatId
            ? {
                id: newChatId,
                peerUserId: uid,
                peerUsername: username,
                peerDeviceId: dev,
                lastMessagePreview: "decrypted hello",
                lastMessageAt: 1000,
                unreadCount: 1,
              }
            : null,
        ),
      } as never,
      messageStore: {
        listByConversation: jest.fn(async (cid: string) =>
          cid === newChatId
            ? [
                {
                  id: randomId("m"),
                  clientId: randomId("c"),
                  conversationId: newChatId,
                  direction: "incoming",
                  kind: "text",
                  plaintext: "decrypted hello",
                  status: "received",
                  senderDeviceId: dev,
                  createdAt: 1000,
                },
              ]
            : [],
        ),
      } as never,
      syncService: {
        listMessageRequests: jest.fn(async () => pending),
        acceptMessageRequestsFromSender,
        onMessageRequestsChanged: jest.fn(() => () => undefined),
        setReactionAppliedHandler: jest.fn(),
      } as never,
    });

    const user = userEvent.setup();
    await renderWithServices(<ChatRoomScreen />, services);

    await waitFor(() => {
      expect(screen.getByTestId("chat-request-privacy-card")).toBeTruthy();
      expect(screen.getByTestId("chat-request-action-bar")).toBeTruthy();
      expect(screen.getByText("1 pending message")).toBeTruthy();
    });
    expect(screen.queryByTestId("chat-composer-input")).toBeNull();

    await user.press(screen.getByTestId("chat-request-accept-button"));

    await waitFor(() => {
      expect(acceptMessageRequestsFromSender).toHaveBeenCalledWith([pending[0]!.id]);
      expect(screen.queryByTestId("chat-request-privacy-card")).toBeNull();
      expect(screen.getByTestId("chat-composer-input")).toBeTruthy();
    });
  });

  it("rejects request and navigates back on Reject", async () => {
    const uid = randomId("uid");
    const dev = randomId("dev");
    const username = `stranger_${randomId("b")}`;
    const pending = makePending(uid, dev, username);

    expoRouter.useLocalSearchParams.mockReturnValue({
      id: "",
      name: username,
      requestSenderKey: `user:${uid.toLowerCase()}`,
      requestUsername: username,
      requestUserId: uid,
      requestDeviceId: dev,
    });

    const rejectMessageRequestsFromSender = jest.fn(async () => undefined);
    const services = mockAppServices({
      syncService: {
        listMessageRequests: jest.fn(async () => pending),
        rejectMessageRequestsFromSender,
        onMessageRequestsChanged: jest.fn(() => () => undefined),
        setReactionAppliedHandler: jest.fn(),
      } as never,
    });

    const user = userEvent.setup();
    await renderWithServices(<ChatRoomScreen />, services);

    await waitFor(() => expect(screen.getByTestId("chat-request-reject-button")).toBeTruthy());
    await user.press(screen.getByTestId("chat-request-reject-button"));

    await waitFor(() => {
      expect(rejectMessageRequestsFromSender).toHaveBeenCalledWith([pending[0]!.id]);
      expect(expoRouter.useRouter().back).toHaveBeenCalled();
    });
  });

  it("blocks sender and navigates back on Block", async () => {
    const uid = randomId("uid");
    const dev = randomId("dev");
    const username = `stranger_${randomId("c")}`;
    const pending = makePending(uid, dev, username);

    expoRouter.useLocalSearchParams.mockReturnValue({
      id: "",
      name: username,
      requestSenderKey: `user:${uid.toLowerCase()}`,
      requestUsername: username,
      requestUserId: uid,
      requestDeviceId: dev,
    });

    const blockSender = jest.fn(async () => ({
      senderKey: `user:${uid.toLowerCase()}`,
      blockedAtMs: Date.now(),
    }));
    const services = mockAppServices({
      syncService: {
        listMessageRequests: jest.fn(async () => pending),
        blockSender,
        onMessageRequestsChanged: jest.fn(() => () => undefined),
        setReactionAppliedHandler: jest.fn(),
      } as never,
    });

    const user = userEvent.setup();
    await renderWithServices(<ChatRoomScreen />, services);

    await waitFor(() => expect(screen.getByTestId("chat-request-block-button")).toBeTruthy());
    await user.press(screen.getByTestId("chat-request-block-button"));

    await waitFor(() => {
      expect(blockSender).toHaveBeenCalledWith({
        senderUserId: uid,
        senderDeviceId: dev,
        senderUsername: username,
        quarantineIds: [pending[0]!.id],
      });
      expect(expoRouter.useRouter().back).toHaveBeenCalled();
    });
  });
});
