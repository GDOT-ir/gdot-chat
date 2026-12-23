import React from "react";
import { fireEvent, render } from "@testing-library/react-native";

import { BleMediaSpeedupModal } from "@/components/mesh/ble-media-speedup-modal";

jest.mock("@/hooks/use-color-scheme", () => ({
  useColorScheme: () => "light",
}));

describe("BleMediaSpeedupModal", () => {
  it("renders nothing when visible is false", async () => {
    const { queryByTestId } = await render(
      <BleMediaSpeedupModal
        visible={false}
        onPairAndUpgrade={jest.fn()}
        onContinueBle={jest.fn()}
      />,
    );
    expect(queryByTestId("ble-speedup-modal")).toBeNull();
  });

  it("triggers onPairAndUpgrade when 'Pair for faster transfer' is tapped", async () => {
    const onPair = jest.fn();
    const onContinue = jest.fn();
    const { getByTestId } = await render(
      <BleMediaSpeedupModal
        visible
        peerLabel="Peer-42"
        onPairAndUpgrade={onPair}
        onContinueBle={onContinue}
      />,
    );

    expect(getByTestId("ble-speedup-modal")).toBeTruthy();
    await fireEvent.press(getByTestId("ble-speedup-pair-btn"));
    expect(onPair).toHaveBeenCalledTimes(1);
    expect(onContinue).not.toHaveBeenCalled();
  });

  it("triggers onContinueBle when 'Continue over BLE' is tapped", async () => {
    const onPair = jest.fn();
    const onContinue = jest.fn();
    const { getByTestId } = await render(
      <BleMediaSpeedupModal
        visible
        onPairAndUpgrade={onPair}
        onContinueBle={onContinue}
      />,
    );

    await fireEvent.press(getByTestId("ble-speedup-continue-btn"));
    expect(onContinue).toHaveBeenCalledTimes(1);
    expect(onPair).not.toHaveBeenCalled();
  });
});

