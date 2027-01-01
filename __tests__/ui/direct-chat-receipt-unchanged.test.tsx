import React from "react";
import { screen, userEvent, waitFor } from "@testing-library/react-native";

import ChatRoomScreen from "@/app/ChatRoom";
import { mockAppServices, randomId, renderWithServices } from "./helpers";

const expoRouter = jest.requireMock("expo-router") as {
  useLocalSearchParams: jest.Mock;
};

describe("1:1 chat is unchanged by the group receipt toggle", () => {
  it("shows no group receipt line and tapping an outgoing text bubble adds none", async () => {
    const chatId = randomId("chat");
    const msgId = randomId("msg");
    const peerName = `Peer_${randomId("n")}`;
    expoRouter.useLocalSearchParams.mockReturnValue({ id: chatId, name: peerName });

    const services = mockAppServices({
      messageStore: {
        listByConversation: jest.fn(async () => [
          {
            id: msgId,
            clientId: randomId("c"),
            conversationId: chatId,
            direction: "outgoing",
            kind: "text",
            plaintext: "direct-hi",
            status: "delivered",
            senderDeviceId: "dev",
            createdAt: Date.now(),
          },
        ]),
      } as never,
      conversationStore: {
        getById: jest.fn(async () => ({
          id: chatId,
          peerUserId: randomId("peer"),
          peerDeviceId: randomId("dev"),
          peerUsername: peerName,
        })),
      } as never,
    });

    const user = userEvent.setup();
    await renderWithServices(<ChatRoomScreen />, services);

    await screen.findByText("direct-hi");
    expect(screen.queryByTestId(`group-receipt-${msgId}`)).toBeNull();

    await user.press(screen.getByText("direct-hi"));
    await waitFor(() => {
      expect(screen.getByText("direct-hi")).toBeTruthy();
    });
    expect(screen.queryByTestId(`group-receipt-${msgId}`)).toBeNull();
    expect(screen.queryByText(/Delivered \d+\/\d+/)).toBeNull();
  });
});
