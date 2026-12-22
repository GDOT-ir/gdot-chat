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

async function enterDigits(user: ReturnType<typeof userEvent.setup>, digits: string) {
  for (const ch of digits) {
    await user.press(screen.getByTestId(`pin-key-${ch}`));
  }
}

describe("LockScreen PIN unlock", () => {
  beforeEach(() => {
    mockUnlock.mockReset();
    mockLockEpoch = 0;
  });

  it("unlocks with numeric keypad (Uint8Array, no TextInput) and zeroes submitted buffer", async () => {
    let seenBytes: Uint8Array | null = null;
    let rawRef: Uint8Array | null = null;
    mockUnlock.mockImplementation(async (arg?: unknown) => {
      if (arg instanceof Uint8Array) {
        rawRef = arg;
        seenBytes = Uint8Array.from(arg);
      }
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
      expect(screen.getByTestId("secure-pin-keypad")).toBeTruthy();
    });
    expect(screen.queryByTestId("lock-pin-input")).toBeNull();

    await enterDigits(user, "12345678");
    await user.press(screen.getByTestId("pin-unlock-button"));

    await waitFor(() => {
      expect(mockUnlock).toHaveBeenCalledTimes(1);
      expect(expoRouter.useRouter().replace).toHaveBeenCalledWith(
        "/(tabs)/chats",
      );
    });
    expect(new TextDecoder().decode(seenBytes!)).toBe("12345678");
    expect(Array.from(rawRef!).every((b) => b === 0)).toBe(true);
  });

  it("shows Securing your PIN while PIN unlock is in flight", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let seenBytes: Uint8Array | null = null;
    mockUnlock.mockImplementation(async (arg?: unknown) => {
      if (arg instanceof Uint8Array) seenBytes = Uint8Array.from(arg);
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
      expect(screen.getByTestId("secure-pin-keypad")).toBeTruthy();
    });

    await enterDigits(user, "87654321");
    await user.press(screen.getByTestId("pin-unlock-button"));

    await waitFor(() => {
      expect(screen.getByLabelText(/Securing your PIN/i)).toBeTruthy();
    });

    release();

    await waitFor(() => {
      expect(new TextDecoder().decode(seenBytes!)).toBe("87654321");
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
function kekMock(mode: "pin" | "pin_biometric", opts: { cached?: boolean } = {}) {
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

  it("shows BOTH the PIN keypad and the fingerprint button; the PIN unlocks even with fingerprint on", async () => {
    mockUnlock.mockResolvedValueOnce({ ok: false, code: "USER_CANCEL" }); // the user dismissed the auto prompt
    let seenBytes: Uint8Array | null = null;
    mockUnlock.mockImplementationOnce(async (arg?: unknown) => {
      if (arg instanceof Uint8Array) seenBytes = Uint8Array.from(arg);
      return { ok: true };
    });
    const services = mockAppServices({ kekManager: kekMock("pin_biometric") as never });
    const user = userEvent.setup();
    renderWithServices(<LockScreen />, services);
    await waitFor(() => {
      expect(screen.getByTestId("secure-pin-keypad")).toBeTruthy();
      expect(screen.getByTestId("biometric-unlock-button")).toBeTruthy();
    });
    await waitFor(() => expect(mockUnlock).toHaveBeenCalledWith(undefined));
    await enterDigits(user, "24681357");
    await user.press(screen.getByTestId("pin-unlock-button"));
    await waitFor(() => {
      expect(new TextDecoder().decode(seenBytes!)).toBe("24681357");
      expect(expoRouter.useRouter().replace).toHaveBeenCalledWith("/(tabs)/chats");
    });
  });

  it("PIN-only lock has no fingerprint button and never auto-prompts", async () => {
    const services = mockAppServices({ kekManager: kekMock("pin") as never });
    renderWithServices(<LockScreen />, services);
    await waitFor(() => expect(screen.getByTestId("secure-pin-keypad")).toBeTruthy());
    expect(screen.queryByTestId("biometric-unlock-button")).toBeNull();
    expect(mockUnlock).not.toHaveBeenCalled();
  });
});

describe("LockScreen SEC-09 hardening (PIN-required & passphrase toggle)", () => {
  beforeEach(() => {
    mockUnlock.mockReset();
    mockLockEpoch = 2_000_000 + Math.floor(Math.random() * 1e6);
    mockUnlock.mockResolvedValue({ ok: true });
  });

  it("warm session with cached passphrase auto-unlocks directly without a legacy Set-PIN screen", async () => {
    const kek = kekMock("pin", { cached: true });
    renderWithServices(<LockScreen />, mockAppServices({ kekManager: kek as never }));
    await waitFor(() => expect(mockUnlock).toHaveBeenCalledWith(undefined));
    expect(screen.queryByText("Set your app PIN")).toBeNull();
  });

  it("passphrase toggle clears typed PIN from input state immediately upon submission and passes Uint8Array", async () => {
    let seenBytes: Uint8Array | null = null;
    mockUnlock.mockImplementationOnce(async (arg?: unknown) => {
      if (arg instanceof Uint8Array) seenBytes = Uint8Array.from(arg);
      return { ok: false, code: "PIN_INVALID" };
    });
    const pin = `pin_${randomId("clr")}`;
    const user = userEvent.setup();
    renderWithServices(<LockScreen />, mockAppServices({ kekManager: kekMock("pin") as never }));
    await user.press(await screen.findByTestId("lock-toggle-input-mode"));
    await waitFor(() => expect(screen.getByTestId("lock-pin-input")).toBeTruthy());
    await user.type(screen.getByTestId("lock-pin-input"), pin);
    await user.press(screen.getByTestId("pin-unlock-button"));
    await waitFor(() => expect(mockUnlock).toHaveBeenCalledTimes(1));
    expect(new TextDecoder().decode(seenBytes!)).toBe(pin);
    expect(screen.getByTestId("lock-pin-input").props.value).toBe("");
  });
});
