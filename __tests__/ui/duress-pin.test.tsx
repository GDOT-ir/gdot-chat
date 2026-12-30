/**
 * Phase 2 round 4 UI: the duress PIN. The lock screen goes straight to the first-launch screen
 * with no message; the Settings screen sets / removes it with the real PIN, refuses a duress PIN
 * equal to the app PIN or not confirmed, warns about the fingerprint shortcut, never shows
 * whether one is set, and a duress PIN typed as the "app PIN" there also ends at sign-in silently.
 * KekManager is mocked (the real flow is covered by the vitest unit, E2E and server-E2E suites).
 */
import React from "react";
import { Alert } from "react-native";
import { screen, userEvent, waitFor } from "@testing-library/react-native";

import DuressPinScreen from "@/app/duress-pin";
import LockScreen from "@/app/lock";
import { AppLockCard } from "@/components/identity/app-lock-card";
import { AppAuthError } from "@/lib/auth/app-auth-error";
import { mockAppServices, randomId, renderWithServices } from "./helpers";

const mockUnlock = jest.fn();
let mockLockEpoch = 9000;

jest.mock("@/lib/providers/app-lock-provider", () => ({
  useAppLock: () => ({
    unlock: (...args: unknown[]) => mockUnlock(...args),
    isUnlocked: false,
    dbReady: false,
    lockEpoch: mockLockEpoch,
    lock: jest.fn(),
    beginSuppressBackgroundLock: jest.fn(),
    endSuppressBackgroundLock: jest.fn(),
  }),
}));

const expoRouter = jest.requireMock("expo-router") as { useRouter: () => { replace: jest.Mock; push: jest.Mock; back: jest.Mock } };

let alertSpy: jest.SpyInstance;
beforeEach(() => {
  mockUnlock.mockReset();
  mockLockEpoch += 1;
  expoRouter.useRouter().replace.mockClear();
  alertSpy = jest.spyOn(Alert, "alert").mockImplementation(() => undefined);
});
afterEach(() => alertSpy.mockRestore());

const pinOf = (p: string) => `${p}_${randomId("d")}`;

function services(mode: "pin" | "pin_biometric" = "pin") {
  const s = mockAppServices();
  const kek = s.kekManager as unknown as Record<string, jest.Mock>;
  kek.getLockMode.mockResolvedValue(mode);
  return { s, kek };
}

describe("lock screen: duress PIN", () => {
  it("ends at the first-launch screen with no alert or message", async () => {
    const { s } = services();
    mockUnlock.mockResolvedValue({ ok: false, code: "SILENT_WIPE" });
    const user = userEvent.setup();
    await renderWithServices(<LockScreen />, s);
    await user.press(await screen.findByTestId("lock-toggle-input-mode"));
    await user.type(await screen.findByPlaceholderText(/App PIN/i), pinOf("duress"));
    await user.press(screen.getByTestId("pin-unlock-button"));
    await waitFor(() => expect(expoRouter.useRouter().replace).toHaveBeenCalledWith("/(auth)/login"));
    expect(alertSpy).not.toHaveBeenCalled();
    expect(screen.queryByTestId("pin-attempts-left")).toBeNull();
  });
});

describe("Settings: duress PIN", () => {
  it("the Settings card links to the duress PIN screen (only with an app PIN)", async () => {
    const { s } = services();
    const user = userEvent.setup();
    await renderWithServices(<AppLockCard />, s);
    await user.press(await screen.findByTestId("settings-duress-row"));
    expect(expoRouter.useRouter().push).toHaveBeenCalledWith("/duress-pin");
  });

  it("saves with the real PIN; explains the consequences; never shows on/off", async () => {
    const { s, kek } = services();
    const user = userEvent.setup();
    await renderWithServices(<DuressPinScreen />, s);
    expect(await screen.findByTestId("duress-consequences")).toBeTruthy();
    expect(screen.queryByText(/\b(On|Off)\b/)).toBeNull();
    expect(screen.queryByTestId("duress-fingerprint-warning")).toBeNull();
    const app = pinOf("app");
    const d = pinOf("duress");
    await user.type(screen.getByTestId("duress-app-pin"), app);
    await user.type(screen.getByTestId("duress-new-pin"), d);
    await user.type(screen.getByTestId("duress-confirm-pin"), d);
    await user.press(screen.getByTestId("duress-save"));
    await waitFor(() => expect(kek.setDuressPin).toHaveBeenCalledWith(app, d));
    expect(alertSpy).toHaveBeenCalledWith("Emergency erase PIN", "Emergency erase PIN saved.");
  });

  it("refuses a duress PIN equal to the app PIN or not confirmed, without calling KekManager", async () => {
    const { s, kek } = services();
    const user = userEvent.setup();
    await renderWithServices(<DuressPinScreen />, s);
    const app = pinOf("same");
    await user.type(await screen.findByTestId("duress-app-pin"), app);
    await user.type(screen.getByTestId("duress-new-pin"), app);
    await user.type(screen.getByTestId("duress-confirm-pin"), app);
    await user.press(screen.getByTestId("duress-save"));
    expect(alertSpy).toHaveBeenLastCalledWith("Emergency erase PIN", "The emergency erase PIN must be different from your app PIN.");
    await user.clear(screen.getByTestId("duress-confirm-pin"));
    await user.clear(screen.getByTestId("duress-new-pin"));
    await user.type(screen.getByTestId("duress-new-pin"), pinOf("one"));
    await user.type(screen.getByTestId("duress-confirm-pin"), pinOf("two"));
    await user.press(screen.getByTestId("duress-save"));
    expect(alertSpy).toHaveBeenLastCalledWith("Emergency erase PIN", "The two emergency erase PINs do not match.");
    expect(kek.setDuressPin).not.toHaveBeenCalled();
  });

  it("wrong app PIN → an error; remove works with the real PIN", async () => {
    const { s, kek } = services();
    kek.setDuressPin.mockRejectedValueOnce(new AppAuthError("AUTH_FAILED"));
    const user = userEvent.setup();
    await renderWithServices(<DuressPinScreen />, s);
    const app = pinOf("app");
    const d = pinOf("duress");
    await user.type(await screen.findByTestId("duress-app-pin"), app);
    await user.type(screen.getByTestId("duress-new-pin"), d);
    await user.type(screen.getByTestId("duress-confirm-pin"), d);
    await user.press(screen.getByTestId("duress-save"));
    await waitFor(() => expect(alertSpy).toHaveBeenCalledWith("Emergency erase PIN", "Wrong app PIN."));
    await user.press(screen.getByTestId("duress-remove"));
    await waitFor(() => expect(kek.removeDuressPin).toHaveBeenCalledWith(app));
  });

  it("the duress PIN typed as the app PIN here: silently to the first-launch screen", async () => {
    const { s, kek } = services();
    kek.removeDuressPin.mockRejectedValueOnce(new AppAuthError("SILENT_WIPE"));
    const user = userEvent.setup();
    await renderWithServices(<DuressPinScreen />, s);
    await user.type(await screen.findByTestId("duress-app-pin"), pinOf("duress"));
    await user.press(screen.getByTestId("duress-remove"));
    await waitFor(() => expect(expoRouter.useRouter().replace).toHaveBeenCalledWith("/(auth)/login"));
    expect(alertSpy).not.toHaveBeenCalled();
  });

  it("warns that the fingerprint shortcut skips the duress PIN", async () => {
    const { s } = services("pin_biometric");
    await renderWithServices(<DuressPinScreen />, s);
    expect(await screen.findByTestId("duress-fingerprint-warning")).toBeTruthy();
  });
});
