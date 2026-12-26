/**
 * FEAT-46 (Option A) UI tests:
 *  - SafetyNumberScreen displays "Allow identified delivery for this chat" switch (off by default)
 *    with the plain-language metadata warning, and toggling calls syncService.setAllowIdentifiedDelivery.
 *  - IdentifiedDeliveryBanner renders warning text and opens chat settings on press.
 */
import React from "react";
import { fireEvent, screen, userEvent, waitFor } from "@testing-library/react-native";

import SafetyNumberScreen from "@/app/safety-number";
import {
  IDENTIFIED_DELIVERY_BANNER_TEXT,
  IDENTIFIED_DELIVERY_WARNING,
  IdentifiedDeliveryBanner,
} from "@/components/chat/identified-delivery-banner";
import { mockAppServices, mockContactTrust, mockIdentityAlerts, randomId, renderWithServices, trustStatus } from "./helpers";

const expoRouter = jest.requireMock("expo-router") as {
  useLocalSearchParams: jest.Mock;
  useRouter: () => { back: jest.Mock; push: jest.Mock };
};

describe("FEAT-46 (Option A): identified delivery UI", () => {
  beforeEach(() => {
    expoRouter.useRouter().back.mockClear();
    expoRouter.useRouter().push.mockClear();
  });

  it("SafetyNumberScreen shows opt-in toggle off by default with warning and persists changes", async () => {
    const peerUserId = randomId("peer");
    const convId = randomId("conv");
    expoRouter.useLocalSearchParams.mockReturnValue({ peerUserId });

    const contactTrust = mockContactTrust();
    contactTrust.statuses.set(peerUserId, trustStatus(peerUserId, { safetyNumber: "1234567890".repeat(6) }));
    const identityAlerts = mockIdentityAlerts();
    const setAllowIdentifiedDelivery = jest.fn(async () => ({ flushed: 1, waiting: 0 }));
    const conversationStore = {
      getByPeer: jest.fn(async () => ({
        id: convId,
        peerUserId,
        peerUsername: "bob",
        peerDeviceId: "dev-1",
        lastMessagePreview: "",
        lastMessageAt: 1,
        unreadCount: 0,
        allowIdentifiedDelivery: false,
      })),
    };
    const services = mockAppServices({
      contactTrust: contactTrust as never,
      identityAlerts: identityAlerts as never,
      conversationStore: conversationStore as never,
      syncService: {
        setAllowIdentifiedDelivery,
        retryIdentityQuarantine: jest.fn(async () => undefined),
      } as never,
    });

    await renderWithServices(<SafetyNumberScreen />, services);

    const toggle = await screen.findByTestId("allow-identified-delivery-toggle");
    expect(toggle.props.value).toBe(false);
    expect(screen.getByTestId("allow-identified-delivery-warning").props.children).toBe(IDENTIFIED_DELIVERY_WARNING);

    fireEvent(toggle, "valueChange", true);
    await waitFor(() => expect(setAllowIdentifiedDelivery).toHaveBeenCalledWith(convId, true));
    await waitFor(() => expect(screen.getByTestId("allow-identified-delivery-toggle").props.value).toBe(true));
  });

  it("IdentifiedDeliveryBanner renders warning and triggers settings navigation", async () => {
    const onOpenSettings = jest.fn();
    const user = userEvent.setup();
    await renderWithServices(
      <IdentifiedDeliveryBanner visible onOpenSettings={onOpenSettings} />,
      mockAppServices(),
    );

    expect(screen.getByTestId("identified-delivery-banner-text").props.children).toBe(IDENTIFIED_DELIVERY_BANNER_TEXT);
    await user.press(screen.getByTestId("identified-delivery-open-settings"));
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });
});
