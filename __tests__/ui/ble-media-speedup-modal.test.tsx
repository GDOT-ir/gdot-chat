import React from "react";
import { fireEvent, render } from "@testing-library/react-native";

import { BleMediaSpeedupModal } from "@/components/mesh/ble-media-speedup-modal";

jest.mock("@/hooks/use-color-scheme", () => ({
  useColorScheme: () => "light",
}));

describe("BleMediaSpeedupModal", () => {
  it("renders nothing when visible is false", () => {
    const { queryByTestId } = render(
      <BleMediaSpeedupModal
        visible={false}
        onPairAndUpgrade={jest.fn()}
        onContinueBle={jest.fn()}
      />,
    );
    expect(queryByTestId("ble-speedup-modal")).toBeNull();
  });

  it("triggers onPairAndUpgrade when 'Pair for faster transfer' is tapped", () => {
    const onPair = jest.fn();
    const onContinue = jest.fn();
    const { getByTestId } = render(
      <BleMediaSpeedupModal
        visible
        peerLabel="Peer-42"
        onPairAndUpgrade={onPair}
        onContinueBle={onContinue}
      />,
    );

    expect(getByTestId("ble-speedup-modal")).toBeTruthy();
    fireEvent.press(getByTestId("ble-speedup-pair-btn"));
    expect(onPair).toHaveBeenCalledTimes(1);
    expect(onContinue).not.toHaveBeenCalled();
  });

  it("triggers onContinueBle when 'Continue over BLE' is tapped", () => {
    const onPair = jest.fn();
    const onContinue = jest.fn();
    const { getByTestId } = render(
      <BleMediaSpeedupModal
        visible
        onPairAndUpgrade={onPair}
        onContinueBle={onContinue}
      />,
    );

    fireEvent.press(getByTestId("ble-speedup-continue-btn"));
    expect(onContinue).toHaveBeenCalledTimes(1);
    expect(onPair).not.toHaveBeenCalled();
  });
});

