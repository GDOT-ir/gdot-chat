/**
 * Lock screen input follows the stored secret kind: numeric PIN → keypad only, password →
 * full keyboard only, unset (legacy installs) → keypad with the mode toggle.
 */
import React from "react";
import { Alert } from "react-native";
import { screen, userEvent, waitFor } from "@testing-library/react-native";

import LockScreen from "@/app/lock";
import * as lockPrefs from "@/lib/session/lock-prefs";
import { mockAppServices, renderWithServices } from "./helpers";

const mockUnlock = jest.fn();
let mockLockEpoch = 7_000_000;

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

const expoRouter = jest.requireMock("expo-router") as { useRouter: () => { replace: jest.Mock } };

function kek(mode: "pin" | "pin_biometric") {
  const s = mockAppServices();
  const k = s.kekManager as unknown as Record<string, jest.Mock>;
  k.getLockMode.mockResolvedValue(mode);
  k.hasCachedPassphrase = jest.fn(() => false);
  return s;
}

function stubKind(kind: "pin" | "passphrase" | undefined) {
  jest.spyOn(lockPrefs, "loadLockPrefs").mockResolvedValue({
    ...lockPrefs.defaultLockPrefs("ios"),
    ...(kind ? { secretKind: kind } : {}),
  });
}

let alertSpy: jest.SpyInstance;
beforeEach(() => {
  mockUnlock.mockReset();
  mockLockEpoch += 1;
  expoRouter.useRouter().replace.mockClear();
  alertSpy = jest.spyOn(Alert, "alert").mockImplementation(() => undefined);
});
afterEach(() => {
  alertSpy.mockRestore();
  jest.restoreAllMocks();
});

describe("Lock screen secret kind", () => {
  it("pin: shows only the numeric keypad and no mode toggle", async () => {
    stubKind("pin");
    await renderWithServices(<LockScreen />, kek("pin"));
    expect(await screen.findByTestId("secure-pin-keypad")).toBeTruthy();
    expect(screen.queryByTestId("lock-pin-input")).toBeNull();
    expect(screen.queryByTestId("lock-toggle-input-mode")).toBeNull();
  });

  it("passphrase: shows only the full-keyboard input and no mode toggle", async () => {
    stubKind("passphrase");
    await renderWithServices(<LockScreen />, kek("pin"));
    expect(await screen.findByTestId("lock-pin-input")).toBeTruthy();
    expect(screen.queryByTestId("secure-pin-keypad")).toBeNull();
    expect(screen.queryByTestId("lock-toggle-input-mode")).toBeNull();
  });

  it("unset (legacy): keeps the keypad and the mode toggle", async () => {
    stubKind(undefined);
    const user = userEvent.setup();
    await renderWithServices(<LockScreen />, kek("pin"));
    expect(await screen.findByTestId("secure-pin-keypad")).toBeTruthy();
    await user.press(screen.getByTestId("lock-toggle-input-mode"));
    expect(await screen.findByTestId("lock-pin-input")).toBeTruthy();
  });

  it("passphrase + biometrics: auto-prompts, and a cancel leaves the password input usable", async () => {
    stubKind("passphrase");
    mockUnlock.mockResolvedValueOnce({ ok: false, code: "USER_CANCEL" }).mockResolvedValueOnce({ ok: true });
    const user = userEvent.setup();
    await renderWithServices(<LockScreen />, kek("pin_biometric"));
    await waitFor(() => expect(mockUnlock).toHaveBeenCalledWith(undefined));
    expect(await screen.findByTestId("lock-pin-input")).toBeTruthy();
    expect(screen.queryByTestId("lock-toggle-input-mode")).toBeNull();
    await user.type(screen.getByTestId("lock-pin-input"), "my-password-1");
    await user.press(screen.getByTestId("pin-unlock-button"));
    await waitFor(() => expect(expoRouter.useRouter().replace).toHaveBeenCalledWith("/(tabs)/chats"));
    const arg = mockUnlock.mock.calls[1]![0] as Uint8Array;
    expect(arg).toBeInstanceOf(Uint8Array);
  });

  it("pin + biometrics reset: falls back to the numeric keypad only", async () => {
    stubKind("pin");
    mockUnlock.mockResolvedValueOnce({ ok: false, code: "BIOMETRIC_RESET" });
    await renderWithServices(<LockScreen />, kek("pin_biometric"));
    await waitFor(() => expect(mockUnlock).toHaveBeenCalledWith(undefined));
    expect(await screen.findByTestId("secure-pin-keypad")).toBeTruthy();
    expect(screen.queryByTestId("lock-pin-input")).toBeNull();
    expect(screen.queryByTestId("lock-toggle-input-mode")).toBeNull();
  });
});
