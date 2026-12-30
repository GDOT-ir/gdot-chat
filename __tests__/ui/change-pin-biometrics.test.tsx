import React from "react";
import { Alert, StyleSheet } from "react-native";
import { screen, userEvent, waitFor } from "@testing-library/react-native";

import ChangePinScreen from "@/app/change-pin";
import { AppAuthError } from "@/lib/auth/app-auth-error";
import { appLockStore, withBiometricPromptSuppression } from "@/lib/session/app-lock-store";
import { mockAppServices, randomId, renderWithServices } from "./helpers";

const mockSuppression = {
  begin: jest.fn(),
  end: jest.fn(),
};

jest.mock("@/lib/providers/app-lock-provider", () => {
  const { appLockStore: store } = jest.requireActual("@/lib/session/app-lock-store");
  return {
    useAppLock: () => ({
      beginSuppressBackgroundLock: () => {
        mockSuppression.begin();
        store.beginSuppressBackgroundLock();
      },
      endSuppressBackgroundLock: () => {
        mockSuppression.end();
        store.endSuppressBackgroundLock();
      },
    }),
  };
});

let alertSpy: jest.SpyInstance;
beforeEach(() => {
  alertSpy = jest.spyOn(Alert, "alert").mockImplementation(() => undefined);
  mockSuppression.begin.mockClear();
  mockSuppression.end.mockClear();
  expect(appLockStore.isSuppressingBackgroundLock()).toBe(false);
});
afterEach(() => alertSpy.mockRestore());

function fixture(mode: "pin" | "pin_biometric", renewed = false) {
  const s = mockAppServices();
  const kek = s.kekManager as unknown as Record<string, jest.Mock>;
  kek.getLockMode.mockResolvedValue(mode);
  const observed: boolean[] = [];
  kek.changePin = jest.fn(async () => {
    observed.push(appLockStore.isSuppressingBackgroundLock());
    if (mode === "pin_biometric") {
      await withBiometricPromptSuppression(async () => {
        observed.push(appLockStore.isSuppressingBackgroundLock());
      });
      observed.push(appLockStore.isSuppressingBackgroundLock());
    }
    return { biometricEnabled: renewed && mode === "pin_biometric" };
  });
  return { s, kek, observed, current: "old_" + randomId("pin"), next: "new_" + randomId("pin") };
}

async function submit(f: ReturnType<typeof fixture>, mismatch = false) {
  const user = userEvent.setup();
  await renderWithServices(<ChangePinScreen />, f.s);
  await user.type(await screen.findByTestId("change-pin-current"), f.current);
  await user.type(screen.getByTestId("change-pin-new"), f.next);
  await user.type(screen.getByTestId("change-pin-confirm"), mismatch ? f.next + "x" : f.next);
  await user.press(screen.getByTestId("change-pin-submit"));
}

describe("FEAT-59 change PIN biometric handling", () => {
  it("suppresses background lock during the change and explains when biometrics were turned off", async () => {
    const f = fixture("pin_biometric", false);
    await submit(f);
    const notice = await screen.findByTestId("change-pin-biometric-disabled");
    expect(notice).toHaveTextContent(/Biometric unlock was turned off/);
    expect(notice).toHaveTextContent(/new PIN or password/);
    expect(notice).toHaveTextContent(/Settings.*App lock & devices/);
    expect(StyleSheet.flatten(notice.props.style).color).toBeTruthy();
    expect(StyleSheet.flatten(notice.props.style).backgroundColor).toBeTruthy();
    expect(alertSpy).toHaveBeenCalledWith(
      "PIN or password changed",
      expect.stringContaining("Biometric unlock was turned off"),
    );
    expect(f.kek.changePin).toHaveBeenCalledWith(f.current, f.next);
    expect(f.observed).toEqual([true, true, true]);
    expect(mockSuppression.begin).toHaveBeenCalledTimes(1);
    expect(mockSuppression.end).toHaveBeenCalledTimes(1);
    expect(appLockStore.isSuppressingBackgroundLock()).toBe(false);
    expect(screen.getByTestId("change-pin-current").props.value).toBe("");
  });

  it.each([
    ["pin_biometric", true],
    ["pin", false],
  ] as const)("shows no biometric notice when mode was %s and renewal result is %s", async (mode, renewed) => {
    const f = fixture(mode, renewed);
    await submit(f);
    expect(await screen.findByTestId("change-pin-success")).toBeTruthy();
    expect(screen.queryByTestId("change-pin-biometric-disabled")).toBeNull();
    expect(alertSpy).toHaveBeenCalledWith(
      "PIN or password changed",
      "Your new PIN or password unlocks the app from now on.",
    );
    expect(appLockStore.isSuppressingBackgroundLock()).toBe(false);
  });

  it("releases suppression and shows no disabled notice when changing the PIN fails", async () => {
    const f = fixture("pin_biometric");
    let during = false;
    f.kek.changePin.mockImplementationOnce(async () => {
      during = appLockStore.isSuppressingBackgroundLock();
      throw new AppAuthError("AUTH_FAILED");
    });
    await submit(f);
    await waitFor(() => expect(screen.getByTestId("change-pin-error")).toHaveTextContent("Wrong current PIN or password."));
    expect(during).toBe(true);
    expect(mockSuppression.begin).toHaveBeenCalledTimes(1);
    expect(mockSuppression.end).toHaveBeenCalledTimes(1);
    expect(appLockStore.isSuppressingBackgroundLock()).toBe(false);
    expect(screen.queryByTestId("change-pin-biometric-disabled")).toBeNull();
  });

  it("does not start suppression for invalid input", async () => {
    const f = fixture("pin_biometric");
    await submit(f, true);
    expect(await screen.findByTestId("change-pin-error")).toHaveTextContent(/do not match/);
    expect(f.kek.changePin).not.toHaveBeenCalled();
    expect(mockSuppression.begin).not.toHaveBeenCalled();
    expect(mockSuppression.end).not.toHaveBeenCalled();
  });
});
