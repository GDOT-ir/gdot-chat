import React from "react";
import { fireEvent, screen, waitFor } from "@testing-library/react-native";

import { BackgroundDeliveryCard } from "@/components/push/background-delivery-card";
import type { PushFallbackController, PushMode, PushTransportState } from "@/lib/push/push-transport";
import { mockAppServices, renderWithServices } from "./helpers";

function makeFakePushController(initial: Partial<PushTransportState> = {}) {
  let state: PushTransportState = {
    mode: "auto",
    activeTransport: "direct_ws",
    fcmConfigured: false,
    fallbackReason: "fcm_not_configured",
    lastProbeAt: null,
    supported: true,
    batteryExempt: false,
    ...initial,
  };
  const listeners = new Set<(s: PushTransportState) => void>();
  const emit = (patch: Partial<PushTransportState>) => {
    state = { ...state, ...patch };
    for (const l of listeners) l(state);
    return state;
  };
  const ctrl = {
    getState: () => state,
    subscribe: (l: (s: PushTransportState) => void) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    setMode: jest.fn(async (mode: PushMode) =>
      emit({
        mode,
        activeTransport: mode === "off" ? "off" : "direct_ws",
        fallbackReason: mode === "direct" ? "manual_direct_mode" : null,
      }),
    ),
    requestBatteryExemption: jest.fn(async () => {
      emit({ batteryExempt: true });
      return true;
    }),
  };
  return ctrl as unknown as PushFallbackController & {
    setMode: jest.Mock;
    requestBatteryExemption: jest.Mock;
  };
}

describe("BackgroundDeliveryCard UI", () => {
  it("switches between Auto, Direct / Intranet, and Off and triggers Samsung/Android battery exemption", async () => {
    const pushController = makeFakePushController();
    const services = mockAppServices({ pushController });

    await renderWithServices(<BackgroundDeliveryCard />, services);

    expect(screen.getByTestId("settings-background-delivery-card")).toBeTruthy();
    expect(screen.getByTestId("settings-battery-guidance")).toBeTruthy();

    await fireEvent.press(screen.getByTestId("bg-mode-direct"));
    await waitFor(() => {
      expect(pushController.setMode).toHaveBeenCalledWith("direct");
    });

    await fireEvent.press(screen.getByTestId("bg-mode-off"));
    await waitFor(() => {
      expect(pushController.setMode).toHaveBeenCalledWith("off");
    });

    await fireEvent.press(screen.getByTestId("settings-battery-exempt-btn"));
    await waitFor(() => {
      expect(pushController.requestBatteryExemption).toHaveBeenCalledTimes(1);
    });
  });
});
