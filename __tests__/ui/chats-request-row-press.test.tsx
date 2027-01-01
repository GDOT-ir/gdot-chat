import React from "react";
import { screen, userEvent, waitFor } from "@testing-library/react-native";

import ChatsScreen from "@/app/(tabs)/chats";
import { mockAppServices, randomId, renderWithServices } from "./helpers";

const expoRouter = jest.requireMock("expo-router") as {
  useRouter: () => { push: jest.Mock };
};

describe("ChatsScreen request-type rows open on press", () => {
  it("opens a direct message request in ChatRoom request mode", async () => {
    const reqUid = randomId("uid");
    const reqDev = randomId("dev");
    const reqName = `stranger_${randomId("s")}`;
    const services = mockAppServices({
      conversationStore: { listAll: jest.fn(async () => []) } as never,
      syncService: {
        listMessageRequests: jest.fn(async () => [
          {
            id: randomId("q"),
            serverEnvelopeId: randomId("e"),
            senderUserId: reqUid,
            senderDeviceId: reqDev,
            senderUsername: reqName,
            kind: "message_request",
            messageType: 3,
            ciphertext: new Uint8Array([1]),
            errorClass: "message_request",
            errorName: "unknown_sender",
            createdAt: Date.now(),
            status: "pending",
            updatedAt: Date.now(),
          },
        ]),
        onMessageRequestsChanged: jest.fn(() => () => undefined),
      } as never,
    });

    const user = userEvent.setup();
    await renderWithServices(<ChatsScreen />, services);
    await waitFor(() => expect(screen.getByText(reqName)).toBeTruthy());

    const push = expoRouter.useRouter().push;
    push.mockClear();
    await user.press(screen.getByTestId("chat-row-0"));

    expect(push).toHaveBeenCalledWith({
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
  });

  it("opens a pending group invite in GroupRoom", async () => {
    const groupId = randomId("grp");
    const title = `Invite_${randomId("t")}`;
    const services = mockAppServices({
      conversationStore: { listAll: jest.fn(async () => []) } as never,
      groupStore: {
        listGroups: jest.fn(async () => [
          {
            id: groupId,
            title,
            inviteState: "pending",
            invitedByUserId: randomId("inviter"),
            createdAt: new Date().toISOString(),
            lastMessageAt: new Date().toISOString(),
          },
        ]),
      } as never,
    });

    const user = userEvent.setup();
    await renderWithServices(<ChatsScreen />, services);
    await waitFor(() => expect(screen.getByText(title)).toBeTruthy());

    const push = expoRouter.useRouter().push;
    push.mockClear();
    await user.press(screen.getByTestId("chat-row-0"));

    expect(push).toHaveBeenCalledWith({
      pathname: "/GroupRoom",
      params: { id: groupId, name: title },
    });
  });
});
