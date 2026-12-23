/**
 * Phase 2 round 3 UI: the lock screen's wrong-PIN countdown and attempts-left warning, the
 * "data erased" path after the last wrong PIN, and the Settings choice of 5 / 10 / 20 attempts.
 * KekManager is mocked (the real counting and wipe are covered by the vitest unit, E2E and
 * server-E2E suites); each test builds its own services.
 */
import React from "react";
import { Alert } from "react-native";
import { screen, userEvent, waitFor } from "@testing-library/react-native";

import LockScreen from "@/app/lock";
import { AppLockCard } from "@/components/identity/app-lock-card";
import { mockAppServices, randomId, renderWithServices } from "./helpers";

const mockUnlock = jest.fn();
let mockLockEpoch = 5000;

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

let alertSpy: jest.SpyInstance;
beforeEach(() => {
  mockUnlock.mockReset();
  mockLockEpoch += 1;
  expoRouter.useRouter().replace.mockClear();
  alertSpy = jest.spyOn(Alert, "alert").mockImplementation(() => undefined);
});
afterEach(() => alertSpy.mockRestore());

function pinServices(...statuses: { failedCount: number; limit: number; attemptsLeft: number; waitMs: number }[]) {
  const services = mockAppServices();
  const kek = services.kekManager as unknown as Record<string, jest.Mock>;
  kek.getLockMode.mockResolvedValue("pin");
  for (const s of statuses.slice(0, -1)) kek.getPinAttemptStatus.mockResolvedValueOnce(s);
  kek.getPinAttemptStatus.mockResolvedValue(statuses.at(-1));
  return { services, kek };
}

describe("lock screen: wrong-PIN limit", () => {
  it("during a delay: countdown shown, Unlock refused; it ends and unlocking works again", async () => {
    const { services } = pinServices(
      { failedCount: 5, limit: 10, attemptsLeft: 5, waitMs: 2_000 },
      { failedCount: 5, limit: 10, attemptsLeft: 5, waitMs: 0 },
    );
    mockUnlock.mockResolvedValue({ ok: true });
    const user = userEvent.setup();
    await renderWithServices(<LockScreen />, services);
    expect((await screen.findByTestId("pin-lockout-countdown")).props.children).toMatch(/Try again in 2s/);
    expect(screen.getByTestId("pin-attempts-left").props.children).toMatch(/5 attempts left/);
    await user.press(screen.getByTestId("lock-toggle-input-mode"));
    const pin = `pin_${randomId("w")}`;
    let seenBytes: Uint8Array | null = null;
    mockUnlock.mockImplementation(async (arg?: unknown) => {
      if (arg instanceof Uint8Array) seenBytes = Uint8Array.from(arg);
      return { ok: true };
    });
    await user.type(screen.getByPlaceholderText(/App PIN/i), pin);
    await user.press(screen.getByTestId("pin-unlock-button"));
    expect(mockUnlock).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByTestId("pin-lockout-countdown")).toBeNull(), { timeout: 5_000 });
    await user.press(screen.getByTestId("pin-unlock-button"));
    await waitFor(() => expect(mockUnlock).toHaveBeenCalledTimes(1));
    expect(new TextDecoder().decode(seenBytes!)).toBe(pin);
  }, 15_000);

  it("a wrong PIN refreshes the warning; on the last attempt it says the next one erases everything", async () => {
    const { services } = pinServices(
      { failedCount: 0, limit: 10, attemptsLeft: 10, waitMs: 0 },
      { failedCount: 9, limit: 10, attemptsLeft: 1, waitMs: 0 },
    );
    mockUnlock.mockResolvedValue({ ok: false, code: "AUTH_FAILED" });
    const user = userEvent.setup();
    await renderWithServices(<LockScreen />, services);
    await user.press(await screen.findByTestId("lock-toggle-input-mode"));
    await screen.findByPlaceholderText(/App PIN/i);
    expect(screen.queryByTestId("pin-attempts-left")).toBeNull();
    await user.type(screen.getByPlaceholderText(/App PIN/i), `pin_${randomId("x")}`);
    await user.press(screen.getByTestId("pin-unlock-button"));
    expect((await screen.findByTestId("pin-attempts-left")).props.children).toMatch(/^Last attempt: one more wrong PIN erases all Gdot Chat data/);
  });

  it("after the last wrong PIN: 'Data erased' and back to sign-in", async () => {
    const { services } = pinServices({ failedCount: 9, limit: 10, attemptsLeft: 1, waitMs: 0 });
    mockUnlock.mockResolvedValue({ ok: false, code: "ATTEMPTS_EXHAUSTED" });
    const user = userEvent.setup();
    await renderWithServices(<LockScreen />, services);
    await user.press(await screen.findByTestId("lock-toggle-input-mode"));
    await user.type(await screen.findByPlaceholderText(/App PIN/i), `pin_${randomId("y")}`);
    await user.press(screen.getByTestId("pin-unlock-button"));
    await waitFor(() => expect(expoRouter.useRouter().replace).toHaveBeenCalledWith("/(auth)/login"));
    expect(alertSpy).toHaveBeenCalledWith("Data erased", expect.stringMatching(/erased.*recovery code/));
  });
});

describe("Settings: erase after N wrong PINs", () => {
  it("shows 5 / 10 / 20 with the current choice selected and saves a new one", async () => {
    const services = mockAppServices();
    const kek = services.kekManager as unknown as Record<string, jest.Mock>;
    kek.getPinAttemptLimit.mockResolvedValueOnce(10).mockResolvedValue(5);
    const user = userEvent.setup();
    await renderWithServices(<AppLockCard />, services);
    expect((await screen.findByTestId("app-lock-limit-10")).props.accessibilityState).toMatchObject({ selected: true });
    expect(screen.getByTestId("app-lock-limit-note").props.children).toMatch(/After 10 wrong app PINs/);
    expect(screen.queryByTestId("app-lock-limit-off")).toBeNull();
    await user.press(screen.getByTestId("app-lock-limit-5"));
    await waitFor(() => expect(kek.setPinAttemptLimit).toHaveBeenCalledWith(5));
    await waitFor(() => expect(screen.getByTestId("app-lock-limit-5").props.accessibilityState).toMatchObject({ selected: true }));
  });

  it("a failed save shows an error and keeps the stored choice", async () => {
    const services = mockAppServices();
    const kek = services.kekManager as unknown as Record<string, jest.Mock>;
    kek.getPinAttemptLimit.mockResolvedValue(20);
    kek.setPinAttemptLimit.mockRejectedValue(new Error("Unlock the app first."));
    const user = userEvent.setup();
    await renderWithServices(<AppLockCard />, services);
    await user.press(await screen.findByTestId("app-lock-limit-5"));
    await waitFor(() => expect(alertSpy).toHaveBeenCalledWith("Wrong-PIN limit", "Unlock the app first."));
    expect(screen.getByTestId("app-lock-limit-20").props.accessibilityState).toMatchObject({ selected: true });
  });
});
