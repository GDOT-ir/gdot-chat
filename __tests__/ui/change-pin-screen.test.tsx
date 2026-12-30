/**
 * Settings → Change PIN or password: reachable from the app lock card, validates the new secret,
 * calls kekManager.changePin, and clears every typed secret afterwards (SEC-09).
 */
import React from "react";
import { Alert } from "react-native";
import { screen, userEvent, waitFor } from "@testing-library/react-native";

import ChangePinScreen from "@/app/change-pin";
import { AppLockCard } from "@/components/identity/app-lock-card";
import { AppAuthError } from "@/lib/auth/app-auth-error";
import { mockAppServices, randomId, renderWithServices } from "./helpers";

jest.mock("@/lib/providers/app-lock-provider", () => ({
  useAppLock: () => ({
    beginSuppressBackgroundLock: jest.fn(),
    endSuppressBackgroundLock: jest.fn(),
    lockPrefs: null,
    setLockPrefs: jest.fn(),
  }),
}));

const expoRouter = jest.requireMock("expo-router") as {
  useRouter: () => { replace: jest.Mock; push: jest.Mock };
};

let alertSpy: jest.SpyInstance;
beforeEach(() => {
  alertSpy = jest.spyOn(Alert, "alert").mockImplementation(() => undefined);
  expoRouter.useRouter().push.mockClear();
});
afterEach(() => alertSpy.mockRestore());

function services() {
  const s = mockAppServices();
  const kek = s.kekManager as unknown as Record<string, jest.Mock>;
  kek.getLockMode.mockResolvedValue("pin");
  kek.changePin = jest.fn(async () => ({ biometricEnabled: false }));
  return { s, kek };
}

async function fill(user: ReturnType<typeof userEvent.setup>, current: string, next: string, confirm: string) {
  await user.type(await screen.findByTestId("change-pin-current"), current);
  await user.type(screen.getByTestId("change-pin-new"), next);
  await user.type(screen.getByTestId("change-pin-confirm"), confirm);
  await user.press(screen.getByTestId("change-pin-submit"));
}

describe("Change PIN or password", () => {
  it("the Settings app lock card links to /change-pin", async () => {
    const { s } = services();
    const user = userEvent.setup();
    await renderWithServices(<AppLockCard />, s);
    await user.press(await screen.findByTestId("settings-change-pin-row"));
    expect(expoRouter.useRouter().push).toHaveBeenCalledWith("/change-pin");
  });

  it("changes the secret and clears all inputs", async () => {
    const { s, kek } = services();
    const user = userEvent.setup();
    await renderWithServices(<ChangePinScreen />, s);
    const current = `old_${randomId("c")}`;
    await fill(user, current, "new-password-1", "new-password-1");
    await waitFor(() => expect(kek.changePin).toHaveBeenCalledWith(current, "new-password-1"));
    expect(await screen.findByTestId("change-pin-success")).toBeTruthy();
    for (const id of ["change-pin-current", "change-pin-new", "change-pin-confirm"]) {
      expect(screen.getByTestId(id).props.value).toBe("");
    }
  });

  it("rejects a mismatched confirmation", async () => {
    const { s, kek } = services();
    const user = userEvent.setup();
    await renderWithServices(<ChangePinScreen />, s);
    await fill(user, "current-secret", "new-password-1", "new-password-2");
    expect(await screen.findByTestId("change-pin-error")).toHaveTextContent(/do not match/);
    expect(kek.changePin).not.toHaveBeenCalled();
  });

  it("rejects a new secret that is too short", async () => {
    const { s, kek } = services();
    const user = userEvent.setup();
    await renderWithServices(<ChangePinScreen />, s);
    await fill(user, "current-secret", "short", "short");
    expect(await screen.findByTestId("change-pin-error")).toHaveTextContent(/at least 8/);
    expect(kek.changePin).not.toHaveBeenCalled();
  });

  it("reports a wrong current PIN or password and clears the inputs", async () => {
    const { s, kek } = services();
    kek.changePin.mockRejectedValueOnce(new AppAuthError("AUTH_FAILED"));
    const user = userEvent.setup();
    await renderWithServices(<ChangePinScreen />, s);
    await fill(user, "wrong-current", "new-password-1", "new-password-1");
    expect(await screen.findByTestId("change-pin-error")).toHaveTextContent("Wrong current PIN or password.");
    expect(screen.getByTestId("change-pin-current").props.value).toBe("");
  });

  it("reminds about a duress code without revealing whether one is set", async () => {
    const { s } = services();
    await renderWithServices(<ChangePinScreen />, s);
    const note = await screen.findByTestId("change-pin-duress-note");
    expect(note).toHaveTextContent(/you use an emergency erase PIN/i);
    expect(screen.queryByText(/duress code is (set|on|off)/i)).toBeNull();
  });
});
