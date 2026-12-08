import React from "react";
import { screen, userEvent, waitFor } from "@testing-library/react-native";

import LockScreen from "@/app/lock";
import { mockAppServices, randomId, renderWithServices } from "./helpers";

const mockUnlock = jest.fn();
let mockLockEpoch = 0;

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

const expoRouter = jest.requireMock("expo-router") as {
  useRouter: () => { replace: jest.Mock };
};

describe("LockScreen PIN unlock", () => {
  beforeEach(() => {
    mockUnlock.mockReset();
    mockLockEpoch = 0;
  });

  it("unlocks with a valid app PIN and navigates to chats", async () => {
    const pin = `pin_${randomId("k")}`;
    mockUnlock.mockResolvedValue({ ok: true });
    const services = mockAppServices({
      kekManager: {
        hasKek: jest.fn(async () => true),
        getLockMode: jest.fn(async () => "pin" as const),
        getPassphraseForDb: jest.fn(async () => "pass"),
        clearCachedPassphrase: jest.fn(),
        hasCachedPassphrase: jest.fn(() => false),
        createKek: jest.fn(async () => ({ biometricEnabled: false })),
        setRequiredPin: jest.fn(async () => undefined),
        enableBiometric: jest.fn(async () => undefined),
        disableBiometric: jest.fn(async () => undefined),
        canUseBiometric: jest.fn(async () => false),
        wipeKek: jest.fn(async () => undefined),
      } as never,
    });
    const user = userEvent.setup();
    renderWithServices(<LockScreen />, services);

    await waitFor(() => {
      expect(screen.getByPlaceholderText(/App PIN/i)).toBeTruthy();
    });

    await user.type(screen.getByPlaceholderText(/App PIN/i), pin);
    await user.press(screen.getByText("Unlock"));

    await waitFor(() => {
      expect(mockUnlock).toHaveBeenCalledWith(pin);
      expect(expoRouter.useRouter().replace).toHaveBeenCalledWith(
        "/(tabs)/chats",
      );
    });
  });

  it("shows Securing your PIN while PIN unlock is in flight", async () => {
    const pin = `pin_${randomId("k")}`;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    mockUnlock.mockImplementation(async () => {
      await gate;
      return { ok: true };
    });
    const services = mockAppServices({
      kekManager: {
        hasKek: jest.fn(async () => true),
        getLockMode: jest.fn(async () => "pin" as const),
        getPassphraseForDb: jest.fn(async () => "pass"),
        clearCachedPassphrase: jest.fn(),
        hasCachedPassphrase: jest.fn(() => false),
        createKek: jest.fn(async () => ({ biometricEnabled: false })),
        setRequiredPin: jest.fn(async () => undefined),
        enableBiometric: jest.fn(async () => undefined),
        disableBiometric: jest.fn(async () => undefined),
        canUseBiometric: jest.fn(async () => false),
        wipeKek: jest.fn(async () => undefined),
      } as never,
    });
    const user = userEvent.setup();
    renderWithServices(<LockScreen />, services);

    await waitFor(() => {
      expect(screen.getByPlaceholderText(/App PIN/i)).toBeTruthy();
    });

    await user.type(screen.getByPlaceholderText(/App PIN/i), pin);
    await user.press(screen.getByText("Unlock"));

    await waitFor(() => {
      expect(screen.getByLabelText(/Securing your PIN/i)).toBeTruthy();
    });

    release();

    await waitFor(() => {
      expect(mockUnlock).toHaveBeenCalledWith(pin);
      expect(expoRouter.useRouter().replace).toHaveBeenCalledWith(
        "/(tabs)/chats",
      );
    });
  });

  it("warm session (cached passphrase) auto-unlocks once without PIN entry", async () => {
    mockUnlock.mockResolvedValue({ ok: true });
    const services = mockAppServices({
      kekManager: {
        hasKek: jest.fn(async () => true),
        getLockMode: jest.fn(async () => "pin" as const),
        getPassphraseForDb: jest.fn(async () => "pass"),
        clearCachedPassphrase: jest.fn(),
        hasCachedPassphrase: jest.fn(() => true),
        createKek: jest.fn(async () => ({ biometricEnabled: false })),
        setRequiredPin: jest.fn(async () => undefined),
        enableBiometric: jest.fn(async () => undefined),
        disableBiometric: jest.fn(async () => undefined),
        canUseBiometric: jest.fn(async () => false),
        wipeKek: jest.fn(async () => undefined),
      } as never,
    });

    renderWithServices(<LockScreen />, services);
    await waitFor(() => {
      expect(mockUnlock).toHaveBeenCalledTimes(1);
      expect(mockUnlock).toHaveBeenCalledWith(undefined);
      expect(expoRouter.useRouter().replace).toHaveBeenCalledWith(
        "/(tabs)/chats",
      );
    });
  });
});

/** A KEK manager mock per test (fresh jest.fn instances, nothing shared). */
function kekMock(mode: "pin" | "pin_biometric" | "biometric_only", opts: { cached?: boolean } = {}) {
  return {
    hasKek: jest.fn(async () => true),
    getLockMode: jest.fn(async () => mode),
    getPassphraseForDb: jest.fn(async () => "pass"),
    clearCachedPassphrase: jest.fn(),
    hasCachedPassphrase: jest.fn(() => opts.cached ?? false),
    createKek: jest.fn(async () => ({ biometricEnabled: false })),
    setRequiredPin: jest.fn(async () => undefined),
    enableBiometric: jest.fn(async () => undefined),
    disableBiometric: jest.fn(async () => undefined),
    canUseBiometric: jest.fn(async () => true),
    wipeKek: jest.fn(async () => undefined),
  };
}

describe("LockScreen PIN + fingerprint shortcut", () => {
  beforeEach(() => {
    mockUnlock.mockReset();
    mockLockEpoch = 1000 + Math.floor(Math.random() * 1e6);
    mockUnlock.mockResolvedValue({ ok: true });
  });

  it("auto fingerprint unlock runs only once under double mount (same lockEpoch)", async () => {
    const services = mockAppServices({ kekManager: kekMock("pin_biometric") as never });
    const first = renderWithServices(<LockScreen />, services);
    await waitFor(() => {
      expect(mockUnlock).toHaveBeenCalledTimes(1);
      expect(mockUnlock).toHaveBeenCalledWith(undefined);
    });
    first.unmount();
    // Strict Mode-style remount with the same lockEpoch must not unlock again.
    renderWithServices(<LockScreen />, services);
    await waitFor(() => {
      expect(screen.getByText("Locked")).toBeTruthy();
    });
    await waitFor(() => {
      expect(mockUnlock).toHaveBeenCalledTimes(1);
    });
  });

  it("shows BOTH the PIN field and the fingerprint button; the PIN unlocks even with fingerprint on", async () => {
    mockUnlock.mockResolvedValueOnce({ ok: false, code: "USER_CANCEL" }); // the user dismissed the auto prompt
    const pin = `pin_${randomId("k")}`;
    const services = mockAppServices({ kekManager: kekMock("pin_biometric") as never });
    const user = userEvent.setup();
    renderWithServices(<LockScreen />, services);
    await waitFor(() => {
      expect(screen.getByPlaceholderText(/App PIN/i)).toBeTruthy();
      expect(screen.getByTestId("biometric-unlock-button")).toBeTruthy();
    });
    await waitFor(() => expect(mockUnlock).toHaveBeenCalledWith(undefined));
    await user.type(screen.getByPlaceholderText(/App PIN/i), pin);
    await user.press(screen.getByText("Unlock"));
    await waitFor(() => {
      expect(mockUnlock).toHaveBeenLastCalledWith(pin);
      expect(expoRouter.useRouter().replace).toHaveBeenCalledWith("/(tabs)/chats");
    });
  });

  it("PIN-only lock has no fingerprint button and never auto-prompts", async () => {
    const services = mockAppServices({ kekManager: kekMock("pin") as never });
    renderWithServices(<LockScreen />, services);
    await waitFor(() => expect(screen.getByPlaceholderText(/App PIN/i)).toBeTruthy());
    expect(screen.queryByTestId("biometric-unlock-button")).toBeNull();
    expect(mockUnlock).not.toHaveBeenCalled();
  });
});

describe("LockScreen legacy fingerprint-only install → PIN becomes required", () => {
  beforeEach(() => {
    mockUnlock.mockReset();
    mockLockEpoch = 2_000_000 + Math.floor(Math.random() * 1e6);
    mockUnlock.mockResolvedValue({ ok: true });
  });

  it("fingerprint unlock, then must set a PIN (same KEK) before the app opens", async () => {
    const kek = kekMock("biometric_only");
    const services = mockAppServices({ kekManager: kek as never });
    const user = userEvent.setup();
    renderWithServices(<LockScreen />, services);

    // Auto fingerprint prompt unwraps the KEK, but the app stays locked.
    await waitFor(() => expect(screen.getByText("Set your app PIN")).toBeTruthy());
    expect(kek.getPassphraseForDb).toHaveBeenCalledTimes(1);
    expect(mockUnlock).not.toHaveBeenCalled();
    expect(expoRouter.useRouter().replace).not.toHaveBeenCalledWith("/(tabs)/chats");

    // Mismatch is refused.
    const pin = `pin_${randomId("n")}`;
    await user.type(screen.getByPlaceholderText(/New app PIN/i), pin);
    await user.type(screen.getByPlaceholderText(/Confirm app PIN/i), `${pin}x`);
    await user.press(screen.getByText("Save PIN and continue"));
    expect(kek.setRequiredPin).not.toHaveBeenCalled();

    await user.clear(screen.getByPlaceholderText(/Confirm app PIN/i));
    await user.type(screen.getByPlaceholderText(/Confirm app PIN/i), pin);
    kek.getLockMode.mockResolvedValue("pin_biometric" as never);
    await user.press(screen.getByText("Save PIN and continue"));
    await waitFor(() => {
      expect(kek.setRequiredPin).toHaveBeenCalledWith(pin);
      expect(mockUnlock).toHaveBeenCalledWith(undefined); // cached KEK, no second prompt
      expect(expoRouter.useRouter().replace).toHaveBeenCalledWith("/(tabs)/chats");
    });
  });

  it("a short PIN is refused", async () => {
    const kek = kekMock("biometric_only");
    const user = userEvent.setup();
    renderWithServices(<LockScreen />, mockAppServices({ kekManager: kek as never }));
    await waitFor(() => expect(screen.getByText("Set your app PIN")).toBeTruthy());
    await user.type(screen.getByPlaceholderText(/New app PIN/i), "123");
    await user.type(screen.getByPlaceholderText(/Confirm app PIN/i), "123");
    await user.press(screen.getByText("Save PIN and continue"));
    expect(kek.setRequiredPin).not.toHaveBeenCalled();
  });

  it("warm session goes straight to 'Set your app PIN' without another fingerprint prompt", async () => {
    const kek = kekMock("biometric_only", { cached: true });
    renderWithServices(<LockScreen />, mockAppServices({ kekManager: kek as never }));
    await waitFor(() => expect(screen.getByText("Set your app PIN")).toBeTruthy());
    expect(kek.getPassphraseForDb).not.toHaveBeenCalled();
    expect(mockUnlock).not.toHaveBeenCalled();
  });

  it("a cancelled fingerprint prompt leaves the fingerprint button to retry", async () => {
    const kek = kekMock("biometric_only");
    kek.getPassphraseForDb.mockRejectedValueOnce(Object.assign(new Error("cancel"), { code: "USER_CANCEL" }));
    const user = userEvent.setup();
    renderWithServices(<LockScreen />, mockAppServices({ kekManager: kek as never }));
    await waitFor(() => expect(screen.getByTestId("biometric-unlock-button")).toBeTruthy());
    await waitFor(() => expect(kek.getPassphraseForDb).toHaveBeenCalledTimes(1));
    await user.press(screen.getByTestId("biometric-unlock-button"));
    await waitFor(() => expect(screen.getByText("Set your app PIN")).toBeTruthy());
    expect(screen.queryByPlaceholderText(/^App PIN/i)).toBeNull();
  });
});
