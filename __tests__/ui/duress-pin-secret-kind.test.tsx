/**
 * Duress code must be typeable on the lock screen: with a digits-only app PIN the lock screen
 * shows only the numeric keypad, so the duress code must be digits only. With a password the
 * full keyboard is shown, so any valid duress code is accepted.
 */
import React from "react";
import { Alert } from "react-native";
import { screen, userEvent, waitFor } from "@testing-library/react-native";

import DuressPinScreen from "@/app/duress-pin";
import * as lockPrefs from "@/lib/session/lock-prefs";
import { mockAppServices, renderWithServices } from "./helpers";

let alertSpy: jest.SpyInstance;
beforeEach(() => {
  alertSpy = jest.spyOn(Alert, "alert").mockImplementation(() => undefined);
});
afterEach(() => {
  alertSpy.mockRestore();
  jest.restoreAllMocks();
});

function stubKind(kind: "pin" | "passphrase" | undefined) {
  jest.spyOn(lockPrefs, "loadLockPrefs").mockResolvedValue({
    ...lockPrefs.defaultLockPrefs("ios"),
    ...(kind ? { secretKind: kind } : {}),
  });
}

function services() {
  const s = mockAppServices();
  const kek = s.kekManager as unknown as Record<string, jest.Mock>;
  kek.getLockMode.mockResolvedValue("pin");
  kek.setDuressPin = jest.fn(async () => undefined);
  return { s, kek };
}

async function save(user: ReturnType<typeof userEvent.setup>, duress: string) {
  await user.type(await screen.findByTestId("duress-app-pin"), "real-app-secret");
  await user.type(screen.getByTestId("duress-new-pin"), duress);
  await user.type(screen.getByTestId("duress-confirm-pin"), duress);
  await user.press(screen.getByTestId("duress-save"));
}

describe("Duress code matches the lock screen input", () => {
  it("app PIN is digits only: rejects a duress code with letters", async () => {
    stubKind("pin");
    const { s, kek } = services();
    const user = userEvent.setup();
    await renderWithServices(<DuressPinScreen />, s);
    await screen.findByPlaceholderText(/digits only/);
    await save(user, "abcd1234");
    await waitFor(() => expect(alertSpy).toHaveBeenCalledWith("Emergency erase PIN", expect.stringMatching(/digits only/)));
    expect(kek.setDuressPin).not.toHaveBeenCalled();
  });

  it("app PIN is digits only: accepts a digits-only duress PIN", async () => {
    stubKind("pin");
    const { s, kek } = services();
    const user = userEvent.setup();
    await renderWithServices(<DuressPinScreen />, s);
    await save(user, "87654321");
    await waitFor(() => expect(kek.setDuressPin).toHaveBeenCalledWith("real-app-secret", "87654321"));
  });

  it("app password: accepts letters or digits and labels it Duress password", async () => {
    stubKind("passphrase");
    const { s, kek } = services();
    const user = userEvent.setup();
    await renderWithServices(<DuressPinScreen />, s);
    await screen.findByPlaceholderText("Emergency erase password again");
    await save(user, "duress-word-9");
    await waitFor(() => expect(kek.setDuressPin).toHaveBeenCalledWith("real-app-secret", "duress-word-9"));
  });

  it("app password: a digits-only duress code is still typeable on the full keyboard", async () => {
    stubKind("passphrase");
    const { s, kek } = services();
    const user = userEvent.setup();
    await renderWithServices(<DuressPinScreen />, s);
    await screen.findByPlaceholderText("Emergency erase password again");
    await save(user, "87654321");
    await waitFor(() => expect(kek.setDuressPin).toHaveBeenCalledWith("real-app-secret", "87654321"));
  });

  it("never reveals whether a duress code is set", async () => {
    stubKind("pin");
    const { s } = services();
    await renderWithServices(<DuressPinScreen />, s);
    await screen.findByTestId("duress-consequences");
    expect(screen.getByText(/never shows whether an emergency erase PIN is set/)).toBeTruthy();
    expect(screen.queryByText(/duress (PIN|password) is (on|off|enabled|disabled)/i)).toBeNull();
  });
});
