/**
 * Link this phone: the inline biometrics switch is gone, a newly created PIN / password records
 * its kind, and Continue goes to the optional biometrics step or straight to Chats.
 */
import React from "react";
import { act, screen, userEvent, waitFor } from "@testing-library/react-native";

import LinkDeviceScreen from "@/app/(auth)/link-device";
import * as lockPrefs from "@/lib/session/lock-prefs";
import { mockAppServices, renderWithServices } from "./helpers";

const mockFlows = {
  startLinkWithServices: jest.fn(),
  pollLinkWithServices: jest.fn(),
  completeLinkWithServices: jest.fn(),
};
jest.mock("@/lib/auth/link-flows", () => ({
  startLinkWithServices: (...a: unknown[]) => mockFlows.startLinkWithServices(...a),
  pollLinkWithServices: (...a: unknown[]) => mockFlows.pollLinkWithServices(...a),
  completeLinkWithServices: (...a: unknown[]) => mockFlows.completeLinkWithServices(...a),
}));
const mockRefresh = jest.fn(async () => undefined);
jest.mock("@/lib/providers/auth-provider", () => ({
  useAuth: () => ({ refresh: mockRefresh, isLoggedIn: false, isLoading: false }),
}));
const mockUnlock = jest.fn(async () => ({ ok: true }));
jest.mock("@/lib/providers/app-lock-provider", () => ({
  useAppLock: () => ({
    unlock: mockUnlock,
    beginSuppressBackgroundLock: jest.fn(),
    endSuppressBackgroundLock: jest.fn(),
  }),
}));

const expoRouter = jest.requireMock("expo-router") as { useRouter: () => { replace: jest.Mock } };

beforeEach(() => {
  jest.useFakeTimers();
  Object.values(mockFlows).forEach((f) => f.mockReset());
  expoRouter.useRouter().replace.mockClear();
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

async function linkThrough(secret: string, opts: { hadKek: boolean; canBio: boolean }) {
  const services = mockAppServices();
  const kek = services.kekManager as unknown as Record<string, jest.Mock>;
  kek.hasKek.mockResolvedValue(opts.hadKek);
  kek.canUseBiometric.mockResolvedValue(opts.canBio);
  mockFlows.startLinkWithServices.mockResolvedValue({
    qr: "gdot-link:v1:x",
    safetyCode: "1234 5678",
    expiresAt: Date.now() + 300_000,
    deviceName: "Test Phone 9",
    linkId: "l1",
  });
  mockFlows.pollLinkWithServices.mockResolvedValue({ status: "approved", userId: "u", sealed: new Uint8Array(1) });
  mockFlows.completeLinkWithServices.mockResolvedValue({ state: "ACTIVE", activatesAt: null, pendingWindowHours: null, contacts: [] });
  const saveSpy = jest.spyOn(lockPrefs, "saveSecretKind").mockResolvedValue(undefined);
  const user = userEvent.setup({ advanceTimers: jest.advanceTimersByTime });
  await renderWithServices(<LinkDeviceScreen />, services);
  await user.type(await screen.findByPlaceholderText(/PIN or password \(min/), secret);
  await user.type(screen.getByPlaceholderText("Confirm PIN or password"), secret);
  await user.press(screen.getByText("Show link code"));
  await act(async () => {
    jest.advanceTimersByTime(2100);
  });
  await screen.findByText("Continue");
  await user.press(screen.getByText("Continue"));
  return { saveSpy, services };
}

describe("Link this phone: PIN or password and biometrics step", () => {
  it("new lock + strong biometrics: saves passphrase kind and offers the biometrics step", async () => {
    const { saveSpy } = await linkThrough("letters-pass", { hadKek: false, canBio: true });
    await waitFor(() => expect(saveSpy).toHaveBeenCalledWith("passphrase"));
    await waitFor(() =>
      expect(expoRouter.useRouter().replace).toHaveBeenCalledWith("/enable-biometrics?next=%2F(tabs)%2Fchats"),
    );
    expect(screen.queryByTestId("link-enable-biometric-switch")).toBeNull();
    expect(mockFlows.startLinkWithServices).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ enableBiometric: false }));
  });

  it("new lock + digits: saves pin kind and goes straight to Chats without biometrics", async () => {
    const { saveSpy } = await linkThrough("12345678", { hadKek: false, canBio: false });
    await waitFor(() => expect(saveSpy).toHaveBeenCalledWith("pin"));
    await waitFor(() => expect(expoRouter.useRouter().replace).toHaveBeenCalledWith("/(tabs)/chats"));
    expect(expoRouter.useRouter().replace).not.toHaveBeenCalledWith("/lock");
  });

  it("existing app lock: does not overwrite the stored secret kind", async () => {
    const { saveSpy } = await linkThrough("12345678", { hadKek: true, canBio: false });
    await waitFor(() => expect(expoRouter.useRouter().replace).toHaveBeenCalledWith("/(tabs)/chats"));
    expect(saveSpy).not.toHaveBeenCalled();
  });
});
