import React from "react";
import { fireEvent, render, waitFor } from "@testing-library/react-native";
import { SealedSenderCard } from "@/components/privacy/sealed-sender-card";

const mockService = {
  isConfigured: jest.fn(() => true),
  getPolicy: jest.fn(async () => "contacts" as const),
  setPolicy: jest.fn(async () => {}),
  rotateDeliveryAccessKey: jest.fn(async () => "AAAAAAAAAAAAAAAAAAAAAA=="),
};

jest.mock("@/lib/services/app-services-context", () => ({
  useAppServices: () => ({ sealedSenderService: mockService }),
}));

jest.mock("@/hooks/use-color-scheme", () => ({
  useColorScheme: () => "light",
}));

describe("SealedSenderCard", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockService.isConfigured.mockReturnValue(true);
    mockService.getPolicy.mockResolvedValue("contacts");
  });

  it("renders active status and switches policy from contacts to anyone", async () => {
    const { getByTestId } = await render(<SealedSenderCard />);
    expect(getByTestId("settings-sealed-sender-status").props.children).toContain("On");
    await fireEvent.press(getByTestId("settings-sealed-policy-anyone"));
    await waitFor(() => expect(mockService.setPolicy).toHaveBeenCalledWith("anyone"));
  });

  it("no longer offers cancelling old invite links here (moved to Settings → Advanced)", async () => {
    const { queryByTestId, getByTestId } = await render(<SealedSenderCard />);
    await waitFor(() => expect(mockService.getPolicy).toHaveBeenCalled());
    expect(queryByTestId("settings-sealed-rotate-key")).toBeNull();
    expect(getByTestId("settings-sealed-sender-help")).toBeTruthy();
  });
});
