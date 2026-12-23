import React from "react";
import { screen, userEvent, waitFor } from "@testing-library/react-native";

import BlockedUsersScreen from "@/app/blocked-users";
import { mockAppServices, randomId, renderWithServices } from "./helpers";

describe("BlockedUsersScreen", () => {
  it("lists blocked senders and unblocks them cleanly", async () => {
    const uid = randomId("uid");
    const senderKey = `user:${uid.toLowerCase()}`;
    const username = `blocked_${randomId("u")}`;

    let blocked = [
      {
        senderKey,
        senderUserId: uid,
        senderUsername: username,
        senderDeviceId: randomId("dev"),
        blockedAtMs: Date.now(),
      },
    ];

    const listBlockedSenders = jest.fn(async () => [...blocked]);
    const unblockSender = jest.fn(async (key: string) => {
      blocked = blocked.filter((b) => b.senderKey !== key);
    });

    const services = mockAppServices({
      syncService: {
        listBlockedSenders,
        unblockSender,
        onMessageRequestsChanged: jest.fn(() => () => undefined),
      } as never,
    });

    const user = userEvent.setup();
    await renderWithServices(<BlockedUsersScreen />, services);

    await waitFor(() => {
      expect(screen.getByText(username)).toBeTruthy();
    });

    await user.press(screen.getByTestId(`unblock-user-${senderKey}`));

    await waitFor(() => {
      expect(unblockSender).toHaveBeenCalledWith(senderKey);
      expect(screen.getByText("No blocked users")).toBeTruthy();
    });
  });
});
