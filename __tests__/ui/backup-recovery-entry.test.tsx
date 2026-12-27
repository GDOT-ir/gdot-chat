/**
 * Phase 3 round 3 — after recovering the account on a new phone (recovery code → new app PIN), the
 * app offers to restore chats from a backup file (/backup-restore?fresh=1). Registering a new
 * account and "sign in on this phone" still go straight to /lock. Account creation is mocked;
 * routing is real. Fresh ids per test.
 */
import React from "react";
import { Alert } from "react-native";
import { screen, userEvent, waitFor } from "@testing-library/react-native";

import SetAppPinScreen from "@/app/(auth)/set-app-pin";
import { setPendingAppPinAuth, takePendingAppPinAuth } from "@/lib/auth/pending-app-pin-auth";
import { mockAppServices, randomId, renderWithServices } from "./helpers";

jest.mock("@/lib/providers/auth-provider", () => ({
  useAuth: () => ({ refresh: jest.fn(async () => undefined), isLoggedIn: false, isLoading: false, signOut: jest.fn(async () => undefined) }),
}));
jest.mock("@/lib/identity/app-hardware-keys", () => ({ setScreenCaptureBlocked: jest.fn() }));
const mockFlows = { recover: jest.fn(async () => undefined), register: jest.fn(async () => undefined), signIn: jest.fn(async () => undefined) };
jest.mock("@/lib/auth/account-flows", () => ({
  registrationErrorMessage: (e: unknown) => (e instanceof Error ? e.message : "failed"),
  recoverWithServices: (...a: unknown[]) => mockFlows.recover(...(a as [])),
  registerWithServices: (...a: unknown[]) => mockFlows.register(...(a as [])),
  signInWithServices: (...a: unknown[]) => mockFlows.signIn(...(a as [])),
}));

const expoRouter = jest.requireMock("expo-router") as { useRouter: () => { replace: jest.Mock } };
let alertSpy: jest.SpyInstance;

function servicesWithKek(hasKek: boolean) {
  const services = mockAppServices();
  (services.kekManager.hasKek as jest.Mock).mockResolvedValue(hasKek);
  (services.kekManager.getLockMode as jest.Mock).mockResolvedValue(hasKek ? "pin" : "none");
  return services;
}

beforeEach(() => {
  takePendingAppPinAuth();
  Object.values(mockFlows).forEach((m) => m.mockClear());
  expoRouter.useRouter().replace.mockClear();
  alertSpy = jest.spyOn(Alert, "alert").mockImplementation(() => undefined);
});
afterEach(() => alertSpy.mockRestore());

async function choosePin(pin: string, confirm = true) {
  const user = userEvent.setup();
  await user.type(screen.getByPlaceholderText(/(App PIN|PIN or password) \(min/), pin);
  if (confirm) await user.type(screen.getByPlaceholderText("Confirm PIN or password"), pin);
  await user.press(screen.getByText(confirm ? "Continue" : "Unlock"));
}

describe("After recovery: offer to restore a backup", () => {
  it("recovering the account opens the restore screen in fresh mode", async () => {
    setPendingAppPinAuth({ kind: "recover", recoveryEntropy: crypto.getRandomValues(new Uint8Array(32)), passphrase: "", deviceName: "Phone " + randomId("d") });
    await renderWithServices(<SetAppPinScreen />, servicesWithKek(false));
    await waitFor(() => expect(screen.getByPlaceholderText("Confirm PIN or password")).toBeTruthy());
    await choosePin("73915284");
    await waitFor(() => expect(expoRouter.useRouter().replace).toHaveBeenCalledWith("/backup-restore?fresh=1"));
    expect(mockFlows.recover).toHaveBeenCalledTimes(1);
    expect(expoRouter.useRouter().replace).not.toHaveBeenCalledWith("/lock");
  });

  it("registering a new account goes straight to Chats; signing in on this phone still goes to /lock", async () => {
    setPendingAppPinAuth({ kind: "register", username: randomId("u"), deviceName: "Phone", recoveryEntropy: crypto.getRandomValues(new Uint8Array(32)) });
    const a = await renderWithServices(<SetAppPinScreen />, servicesWithKek(false));
    await waitFor(() => expect(screen.getByPlaceholderText("Confirm PIN or password")).toBeTruthy());
    await choosePin("48264826");
    await waitFor(() => expect(expoRouter.useRouter().replace).toHaveBeenCalledWith("/(tabs)/chats"));
    expect(expoRouter.useRouter().replace).not.toHaveBeenCalledWith("/lock");
    await a.unmount();
    expoRouter.useRouter().replace.mockClear();
    setPendingAppPinAuth({ kind: "signin" });
    await renderWithServices(<SetAppPinScreen />, servicesWithKek(true));
    await waitFor(() => expect(screen.getByText("Unlock")).toBeTruthy());
    await choosePin("48264826", false);
    await waitFor(() => expect(expoRouter.useRouter().replace).toHaveBeenCalledWith("/lock"));
    expect(expoRouter.useRouter().replace).not.toHaveBeenCalledWith("/backup-restore?fresh=1");
  });

  it("recovery on a phone with strong biometrics offers the biometrics step before the fresh restore", async () => {
    setPendingAppPinAuth({ kind: "recover", recoveryEntropy: crypto.getRandomValues(new Uint8Array(32)), passphrase: "", deviceName: "Phone " + randomId("d") });
    const services = servicesWithKek(false);
    (services.kekManager.canUseBiometric as jest.Mock).mockResolvedValue(true);
    await renderWithServices(<SetAppPinScreen />, services);
    await waitFor(() => expect(screen.getByPlaceholderText("Confirm PIN or password")).toBeTruthy());
    await choosePin("73915284");
    await waitFor(() =>
      expect(expoRouter.useRouter().replace).toHaveBeenCalledWith(
        `/enable-biometrics?next=${encodeURIComponent("/backup-restore?fresh=1")}`,
      ),
    );
    expect(expoRouter.useRouter().replace).not.toHaveBeenCalledWith("/lock");
  });
});
