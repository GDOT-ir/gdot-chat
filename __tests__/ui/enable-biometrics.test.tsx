/**
 * Optional biometrics step after setting a new PIN or password. KekManager is mocked; routing and
 * the background-lock suppression are exercised through the real screen.
 */
import React from "react";
import { screen, userEvent, waitFor } from "@testing-library/react-native";

import EnableBiometricsScreen, { safeEnableBiometricsNext } from "@/app/enable-biometrics";
import { mockAppServices, renderWithServices } from "./helpers";

const mockBegin = jest.fn();
const mockEnd = jest.fn();
jest.mock("@/lib/providers/app-lock-provider", () => ({
  useAppLock: () => ({
    beginSuppressBackgroundLock: mockBegin,
    endSuppressBackgroundLock: mockEnd,
  }),
}));

const expoRouter = jest.requireMock("expo-router") as {
  useRouter: () => { replace: jest.Mock };
  useLocalSearchParams: jest.Mock;
};

function setup(opts: { next?: unknown; enable?: () => Promise<void> } = {}) {
  expoRouter.useLocalSearchParams.mockReturnValue(opts.next === undefined ? {} : { next: opts.next });
  const services = mockAppServices();
  const kek = services.kekManager as unknown as Record<string, jest.Mock>;
  kek.enableBiometric = jest.fn(opts.enable ?? (async () => undefined));
  return { services, kek };
}

beforeEach(() => {
  expoRouter.useRouter().replace.mockClear();
  mockBegin.mockClear();
  mockEnd.mockClear();
});

describe("Enable biometrics step", () => {
  it("shows the enable and skip choices", async () => {
    const { services } = setup();
    await renderWithServices(<EnableBiometricsScreen />, services);
    expect(await screen.findByTestId("enable-biometrics-screen")).toBeTruthy();
    expect(screen.getByTestId("enable-biometrics-enable")).toBeTruthy();
    expect(screen.getByText("Skip for now")).toBeTruthy();
    expect(screen.getByText(/always stays as the fallback/)).toBeTruthy();
  });

  it("Enable suppresses background lock, turns biometrics on, and continues to next", async () => {
    const { services, kek } = setup({ next: "/(tabs)/chats" });
    const user = userEvent.setup();
    await renderWithServices(<EnableBiometricsScreen />, services);
    await user.press(await screen.findByTestId("enable-biometrics-enable"));
    await waitFor(() => expect(expoRouter.useRouter().replace).toHaveBeenCalledWith("/(tabs)/chats"));
    expect(kek.enableBiometric).toHaveBeenCalledTimes(1);
    expect(mockBegin).toHaveBeenCalled();
    expect(mockEnd).toHaveBeenCalled();
    expect(mockBegin.mock.invocationCallOrder[0]).toBeLessThan(kek.enableBiometric.mock.invocationCallOrder[0]!);
  });

  it("Skip leaves biometrics off and continues to next", async () => {
    const { services, kek } = setup({ next: encodeURIComponent("/backup-restore?fresh=1") });
    const user = userEvent.setup();
    await renderWithServices(<EnableBiometricsScreen />, services);
    await user.press(await screen.findByTestId("enable-biometrics-skip"));
    await waitFor(() => expect(expoRouter.useRouter().replace).toHaveBeenCalledWith("/backup-restore?fresh=1"));
    expect(kek.enableBiometric).not.toHaveBeenCalled();
  });

  it("a failed or cancelled enable still continues and ends suppression", async () => {
    const { services } = setup({
      next: "/(tabs)/chats",
      enable: async () => {
        throw new Error("cancelled");
      },
    });
    const user = userEvent.setup();
    await renderWithServices(<EnableBiometricsScreen />, services);
    await user.press(await screen.findByTestId("enable-biometrics-enable"));
    await waitFor(() => expect(expoRouter.useRouter().replace).toHaveBeenCalledWith("/(tabs)/chats"));
    expect(mockEnd).toHaveBeenCalled();
  });

  it("an unsafe next falls back to Chats", async () => {
    const { services } = setup({ next: "https://evil.example/steal" });
    const user = userEvent.setup();
    await renderWithServices(<EnableBiometricsScreen />, services);
    await user.press(await screen.findByTestId("enable-biometrics-skip"));
    await waitFor(() => expect(expoRouter.useRouter().replace).toHaveBeenCalledWith("/(tabs)/chats"));
  });

  it("allowlist accepts only the two internal destinations", () => {
    expect(safeEnableBiometricsNext("/(tabs)/chats")).toBe("/(tabs)/chats");
    expect(safeEnableBiometricsNext("%2F(tabs)%2Fchats")).toBe("/(tabs)/chats");
    expect(safeEnableBiometricsNext("/backup-restore?fresh=1")).toBe("/backup-restore?fresh=1");
    expect(safeEnableBiometricsNext("/duress-pin")).toBe("/(tabs)/chats");
    expect(safeEnableBiometricsNext(["/lock"])).toBe("/(tabs)/chats");
    expect(safeEnableBiometricsNext(undefined)).toBe("/(tabs)/chats");
    expect(safeEnableBiometricsNext("%E0%A4%A")).toBe("/(tabs)/chats");
  });
});
