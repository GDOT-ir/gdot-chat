/**
 * Phase 2 round 2 UI: lock-screen states of the hardware+PIN DB key (fingerprint shortcut reset,
 * one PIN unlock to finish the upgrade, this phone's secure key gone) and the Settings note on a
 * phone without secure hardware. KekManager is mocked (its flows are covered by vitest unit,
 * E2E and server-E2E suites); each test builds its own services.
 */
import React from "react";
import { Alert } from "react-native";
import { screen, waitFor } from "@testing-library/react-native";

import LockScreen from "@/app/lock";
import { AppLockCard } from "@/components/identity/app-lock-card";
import { mockAppServices, renderWithServices } from "./helpers";

const mockUnlock = jest.fn();
let mockLockEpoch = 1000;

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

let alertSpy: jest.SpyInstance;
beforeEach(() => {
  mockUnlock.mockReset();
  mockLockEpoch += 1; // fresh auto-unlock epoch per test
  alertSpy = jest.spyOn(Alert, "alert").mockImplementation(() => undefined);
});
afterEach(() => alertSpy.mockRestore());

function servicesWithMode(...modes: string[]) {
  const services = mockAppServices();
  const kek = services.kekManager as unknown as Record<string, jest.Mock>;
  for (const m of modes) kek.getLockMode.mockResolvedValueOnce(m);
  kek.getLockMode.mockResolvedValue(modes.at(-1));
  return { services, kek };
}

describe("lock screen: hardware-bound DB key states", () => {
  it("fingerprint shortcut reset: alert, then PIN only (no fingerprint button)", async () => {
    mockUnlock.mockResolvedValue({ ok: false, code: "BIOMETRIC_RESET" });
    const { services } = servicesWithMode("pin_biometric", "pin");
    await renderWithServices(<LockScreen />, services);
    await waitFor(() => expect(alertSpy).toHaveBeenCalledWith(expect.stringMatching(/^(Face ID|Touch ID|Fingerprint|Biometrics) shortcut reset$/), expect.stringContaining("app PIN")));
    await waitFor(() => expect(screen.queryByTestId("biometric-unlock-button")).toBeNull());
    expect(screen.getByTestId("secure-pin-keypad")).toBeTruthy();
  });

  it("old fingerprint copy: asks for the PIN once to finish the upgrade", async () => {
    mockUnlock.mockResolvedValue({ ok: false, code: "PIN_UPGRADE_REQUIRED" });
    const { services } = servicesWithMode("pin_biometric");
    await renderWithServices(<LockScreen />, services);
    await waitFor(() => expect(alertSpy).toHaveBeenCalledWith("Enter your app PIN", expect.stringContaining("security upgrade")));
    expect(screen.getByTestId("secure-pin-keypad")).toBeTruthy();
  });

  it("this phone's secure key is gone: a clear message, no crash", async () => {
    mockUnlock.mockResolvedValue({ ok: false, code: "DEVICE_KEY_GONE" });
    const { services } = servicesWithMode("pin_biometric");
    await renderWithServices(<LockScreen />, services);
    await waitFor(() => expect(alertSpy).toHaveBeenCalledWith("This phone's secure key is gone", expect.stringContaining("recovery code")));
    expect(screen.getByText("Locked")).toBeTruthy();
  });
});

describe("Settings app-lock card: protection of the local key", () => {
  it("software-only phone shows the weaker-protection note; a hardware phone does not", async () => {
    const soft = mockAppServices();
    (soft.kekManager as unknown as Record<string, jest.Mock>).getLocalKeyProtection.mockResolvedValue("software");
    const { unmount } = await renderWithServices(<AppLockCard />, soft);
    expect(await screen.findByTestId("app-lock-weak-protection")).toBeTruthy();
    await unmount();

    const hard = mockAppServices();
    await renderWithServices(<AppLockCard />, hard);
    await screen.findByTestId("app-lock-pin-state");
    await waitFor(() => expect((hard.kekManager as unknown as Record<string, jest.Mock>).getLocalKeyProtection).toHaveBeenCalled());
    expect(screen.queryByTestId("app-lock-weak-protection")).toBeNull();
  });
});
