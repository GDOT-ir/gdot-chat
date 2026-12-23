import React from "react";
import { act, screen, userEvent, waitFor } from "@testing-library/react-native";

import ChatsScreen from "@/app/(tabs)/chats";
import { mockAppServices, randomId, renderWithServices } from "./helpers";

const expoRouter = jest.requireMock("expo-router") as {
  useRouter: () => { push: jest.Mock };
};

describe("ChatsScreen inline message requests (Style 1)", () => {
  it("renders inline request rows with Request badge, navigates to ChatRoom request mode, and updates live", async () => {
    const reqUid = randomId("uid");
    const reqDev = randomId("dev");
    const reqName = `stranger_${randomId("s")}`;
    const chatPeer = `friend_${randomId("f")}`;
    const listeners = new Set<() => void>();

    let pending = [
      {
        id: randomId("q"),
        serverEnvelopeId: randomId("e"),
        senderUserId: reqUid,
        senderDeviceId: reqDev,
        senderUsername: reqName,
        kind: "message_request" as const,
        messageType: 3,
        ciphertext: new Uint8Array([1]),
        errorClass: "message_request",
        errorName: "unknown_sender",
        createdAt: 5000,
        status: "pending" as const,
        updatedAt: 5000,
      },
      {
        id: randomId("q"),
        serverEnvelopeId: randomId("e"),
        senderUserId: reqUid,
        senderDeviceId: reqDev,
        senderUsername: reqName,
        kind: "message_request" as const,
        messageType: 3,
        ciphertext: new Uint8Array([2]),
        errorClass: "message_request",
        errorName: "unknown_sender",
        createdAt: 6000,
        status: "pending" as const,
        updatedAt: 6000,
      },
    ];

    const services = mockAppServices({
      conversationStore: {
        listAll: jest.fn(async () => [
          {
            id: randomId("chat"),
            peerUserId: randomId("uid"),
            peerUsername: chatPeer,
            peerDeviceId: randomId("dev"),
            lastMessagePreview: "hey friend",
            lastMessageAt: 4000,
            unreadCount: 0,
          },
        ]),
      } as never,
      syncService: {
        listMessageRequests: jest.fn(async () => [...pending]),
        onMessageRequestsChanged: jest.fn((cb: () => void) => {
          listeners.add(cb);
          return () => listeners.delete(cb);
        }),
      } as never,
    });

    const user = userEvent.setup();
    await renderWithServices(<ChatsScreen />, services);

    await waitFor(() => {
      expect(screen.getByText(reqName)).toBeTruthy();
      expect(screen.getByText(chatPeer)).toBeTruthy();
    });
    expect(screen.getByText("Request")).toBeTruthy();
    expect(screen.getByText("Message request · 2 messages")).toBeTruthy();

    await user.press(screen.getByText(reqName));
    expect(expoRouter.useRouter().push).toHaveBeenCalledWith({
      pathname: "/ChatRoom",
      params: {
        id: "",
        name: reqName,
        requestSenderKey: `user:${reqUid.toLowerCase()}`,
        requestUsername: reqName,
        requestUserId: reqUid,
        requestDeviceId: reqDev,
      },
    });

    // Live update: new stranger arrives without remounting ChatsScreen
    const liveName = `live_${randomId("l")}`;
    pending = [
      ...pending,
      {
        id: randomId("q"),
        serverEnvelopeId: randomId("e"),
        senderUserId: randomId("uid"),
        senderDeviceId: randomId("dev"),
        senderUsername: liveName,
        kind: "message_request",
        messageType: 3,
        ciphertext: new Uint8Array([3]),
        errorClass: "message_request",
        errorName: "unknown_sender",
        createdAt: 7000,
        status: "pending",
        updatedAt: 7000,
      },
    ];
    await act(() => {
      for (const l of listeners) l();
    });
    await waitFor(() => expect(screen.getByText(liveName)).toBeTruthy());
  });
});
