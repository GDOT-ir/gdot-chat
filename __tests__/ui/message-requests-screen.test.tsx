import React from "react";
import { act, screen, userEvent, waitFor } from "@testing-library/react-native";

import MessageRequestsScreen from "@/app/message-requests";
import { mockAppServices, randomId, renderWithServices } from "./helpers";

const expoRouter = jest.requireMock("expo-router") as {
  useRouter: () => { push: jest.Mock; back: jest.Mock };
};

describe("MessageRequestsScreen", () => {
  it("groups requests by sender, accepts into ChatRoom, rejects, blocks, and updates live", async () => {
    const acceptId1 = randomId("req");
    const acceptId2 = randomId("req");
    const rejectId = randomId("req");
    const blockId = randomId("req");
    const acceptUid = randomId("uid");
    const rejectUid = randomId("uid");
    const blockUid = randomId("uid");
    const acceptName = `sender_${randomId("a")}`;
    const rejectName = `sender_${randomId("b")}`;
    const blockName = `sender_${randomId("c")}`;
    const newConvId = randomId("conv");

    let pending = [
      {
        id: acceptId1,
        serverEnvelopeId: randomId("env"),
        senderUserId: acceptUid,
        senderDeviceId: randomId("dev"),
        senderUsername: acceptName,
        kind: "message_request" as const,
        messageType: 3,
        ciphertext: new Uint8Array([1]),
        errorClass: "message_request",
        errorName: "unknown_sender",
        createdAt: 1000,
        status: "pending" as const,
        updatedAt: 1000,
      },
      {
        id: acceptId2,
        serverEnvelopeId: randomId("env"),
        senderUserId: acceptUid,
        senderDeviceId: randomId("dev"),
        senderUsername: acceptName,
        kind: "message_request" as const,
        messageType: 3,
        ciphertext: new Uint8Array([1]),
        errorClass: "message_request",
        errorName: "unknown_sender",
        createdAt: 2000,
        status: "pending" as const,
        updatedAt: 2000,
      },
      {
        id: rejectId,
        serverEnvelopeId: randomId("env"),
        senderUserId: rejectUid,
        senderDeviceId: randomId("dev"),
        senderUsername: rejectName,
        kind: "message_request" as const,
        messageType: 3,
        ciphertext: new Uint8Array([2]),
        errorClass: "message_request",
        errorName: "unknown_sender",
        createdAt: 1500,
        status: "pending" as const,
        updatedAt: 1500,
      },
      {
        id: blockId,
        serverEnvelopeId: randomId("env"),
        senderUserId: blockUid,
        senderDeviceId: randomId("dev"),
        senderUsername: blockName,
        kind: "message_request" as const,
        messageType: 3,
        ciphertext: new Uint8Array([3]),
        errorClass: "message_request",
        errorName: "unknown_sender",
        createdAt: 1200,
        status: "pending" as const,
        updatedAt: 1200,
      },
    ];

    const listeners = new Set<() => void>();
    const notify = () => {
      for (const l of listeners) l();
    };

    const acceptMessageRequestsFromSender = jest.fn(async (ids: string[]) => {
      pending = pending.filter((x) => !ids.includes(x.id));
      notify();
      return {
        id: newConvId,
        peerUserId: acceptUid,
        peerUsername: acceptName,
        peerDeviceId: "dev",
        lastMessagePreview: "",
        lastMessageAt: 2000,
        unreadCount: 0,
      };
    });
    const rejectMessageRequestsFromSender = jest.fn(async (ids: string[]) => {
      pending = pending.filter((x) => !ids.includes(x.id));
      notify();
    });
    const blockSender = jest.fn(async (input: { quarantineIds?: string[] }) => {
      const ids = input.quarantineIds ?? [];
      pending = pending.filter((x) => !ids.includes(x.id));
      notify();
      return { senderKey: `user:${blockUid}`, blockedAtMs: Date.now() };
    });
    const listMessageRequests = jest.fn(async () => [...pending]);

    const services = mockAppServices({
      syncService: {
        listMessageRequests,
        acceptMessageRequestsFromSender,
        rejectMessageRequestsFromSender,
        blockSender,
        onMessageRequestsChanged: jest.fn((cb: () => void) => {
          listeners.add(cb);
          return () => listeners.delete(cb);
        }),
        retryIdentityQuarantine: jest.fn(async () => undefined),
        stop: jest.fn(async () => undefined),
      } as never,
    });

    const user = userEvent.setup();
    await renderWithServices(<MessageRequestsScreen />, services);

    await waitFor(() => {
      expect(screen.getByText(acceptName)).toBeTruthy();
      expect(screen.getByText("Message request · 2 messages")).toBeTruthy();
      expect(screen.getByText(rejectName)).toBeTruthy();
      expect(screen.getByText(blockName)).toBeTruthy();
    });

    // Accept grouped sender -> navigates into ChatRoom
    await user.press(screen.getByTestId(`request-accept-user:${acceptUid.toLowerCase()}`));
    await waitFor(() =>
      expect(acceptMessageRequestsFromSender).toHaveBeenCalledWith([acceptId1, acceptId2]),
    );
    expect(expoRouter.useRouter().push).toHaveBeenCalledWith({
      pathname: "/ChatRoom",
      params: { id: newConvId, name: acceptName },
    });

    // Reject second sender
    await user.press(screen.getByTestId(`request-reject-user:${rejectUid.toLowerCase()}`));
    await waitFor(() =>
      expect(rejectMessageRequestsFromSender).toHaveBeenCalledWith([rejectId]),
    );

    // Block third sender
    await user.press(screen.getByTestId(`request-block-user:${blockUid.toLowerCase()}`));
    await waitFor(() =>
      expect(blockSender).toHaveBeenCalledWith(
        expect.objectContaining({
          senderUserId: blockUid,
          quarantineIds: [blockId],
        }),
      ),
    );

    await waitFor(() => {
      expect(screen.getByText("No pending message requests.")).toBeTruthy();
    });

    // Live arrival updates screen without remount
    const liveName = `live_${randomId("d")}`;
    pending = [
      {
        id: randomId("req"),
        serverEnvelopeId: randomId("env"),
        senderUserId: randomId("uid"),
        senderDeviceId: randomId("dev"),
        senderUsername: liveName,
        kind: "message_request",
        messageType: 3,
        ciphertext: new Uint8Array([4]),
        errorClass: "message_request",
        errorName: "unknown_sender",
        createdAt: 5000,
        status: "pending",
        updatedAt: 5000,
      },
    ];
    await act(() => notify());
    await waitFor(() => expect(screen.getByText(liveName)).toBeTruthy());
  });
});
