import React from "react";
import { fireEvent, screen, waitFor } from "@testing-library/react-native";

import { BackgroundDeliveryCard } from "@/components/push/background-delivery-card";
import type { PushFallbackController, PushTransportState } from "@/lib/push/push-transport";
import { mockAppServices, renderWithServices } from "./helpers";

/**
 * SEC-29: the Settings button always delegates to requestBatteryExemption. On play the native module
 * opens the standard battery settings instead of doing nothing; the card must stay usable either way.
 */
function makeController() {
  const state: PushTransportState = {
    mode: "auto",
    activeTransport: "direct_ws",
    fcmConfigured: false,
    fallbackReason: null,
    lastProbeAt: null,
    supported: true,
    batteryExempt: false,
  };
  const ctrl = {
    getState: () => state,
    subscribe: () => () => undefined,
    setMode: jest.fn(async () => state),
    requestBatteryExemption: jest.fn(async () => {
      return true;
    }),
  };
  return ctrl as unknown as PushFallbackController & { requestBatteryExemption: jest.Mock };
}

describe("BackgroundDeliveryCard battery button (SEC-29)", () => {
  it("intranet: tapping the button requests the battery exemption once", async () => {
    const pushController = makeController();
    await renderWithServices(<BackgroundDeliveryCard />, mockAppServices({ pushController }));
    await fireEvent.press(screen.getByTestId("settings-battery-exempt-btn"));
    await waitFor(() => expect(pushController.requestBatteryExemption).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId("settings-battery-guidance")).toBeTruthy();
  });

  it("play fallback: button still triggers the request when the native side opens settings (returns true)", async () => {
    const pushController = makeController();
    await renderWithServices(<BackgroundDeliveryCard />, mockAppServices({ pushController }));
    const btn = screen.getByTestId("settings-battery-exempt-btn");
    await fireEvent.press(btn);
    await fireEvent.press(btn);
    await waitFor(() => expect(pushController.requestBatteryExemption).toHaveBeenCalledTimes(2));
    // Still not exempt, so the button remains available for another attempt.
    expect(screen.getByTestId("settings-battery-exempt-btn")).toBeTruthy();
  });

  it("hides the button once the app is exempt", async () => {
    const pushController = makeController();
    (pushController.getState as () => PushTransportState) = () => ({
      mode: "auto",
      activeTransport: "direct_ws",
      fcmConfigured: false,
      fallbackReason: null,
      lastProbeAt: null,
      supported: true,
      batteryExempt: true,
    });
    await renderWithServices(<BackgroundDeliveryCard />, mockAppServices({ pushController }));
    expect(screen.queryByTestId("settings-battery-exempt-btn")).toBeNull();
  });
});
