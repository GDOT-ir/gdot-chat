import React from "react";
import { Alert } from "react-native";
import { act, screen, userEvent, waitFor } from "@testing-library/react-native";

import LockScreen from "@/app/lock";
import { messageForAppAuthCode } from "@/lib/auth/app-auth-error";
import type { BiometricLabelInfo } from "@/lib/session/biometric-label";
import { mockAppServices, randomId, renderWithServices } from "./helpers";

const mockUnlock = jest.fn();
let mockLockEpoch = 0;

const DEFAULT_BIOMETRIC_LABEL: BiometricLabelInfo = {
  kind: "fingerprint",
  label: "fingerprint",
  capitalized: "Fingerprint",
};
let mockBiometricInfo: BiometricLabelInfo = DEFAULT_BIOMETRIC_LABEL;

jest.mock("@/lib/session/biometric-label", () => {
  const actual = jest.requireActual("@/lib/session/biometric-label");
  return {
    ...actual,
    useBiometricLabel: () => mockBiometricInfo,
  };
});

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
    mockBiometricInfo = DEFAULT_BIOMETRIC_LABEL;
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
    await renderWithServices(<LockScreen />, services);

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
    await renderWithServices(<LockScreen />, services);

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

    await renderWithServices(<LockScreen />, services);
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
    mockBiometricInfo = DEFAULT_BIOMETRIC_LABEL;
    mockUnlock.mockResolvedValue({ ok: true });
  });

  it("auto fingerprint unlock runs only once under double mount (same lockEpoch)", async () => {
    const services = mockAppServices({ kekManager: kekMock("pin_biometric") as never });
    const first = await renderWithServices(<LockScreen />, services);
    await waitFor(() => {
      expect(mockUnlock).toHaveBeenCalledTimes(1);
      expect(mockUnlock).toHaveBeenCalledWith(undefined);
    });
    await first.unmount();
    // Strict Mode-style remount with the same lockEpoch must not unlock again.
    await renderWithServices(<LockScreen />, services);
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
    await renderWithServices(<LockScreen />, services);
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
    await renderWithServices(<LockScreen />, services);
    await waitFor(() => expect(screen.getByTestId("secure-pin-keypad")).toBeTruthy());
    expect(screen.queryByTestId("biometric-unlock-button")).toBeNull();
    expect(mockUnlock).not.toHaveBeenCalled();
  });
});

describe("LockScreen SEC-09 hardening (PIN-required & passphrase toggle)", () => {
  beforeEach(() => {
    mockUnlock.mockReset();
    mockLockEpoch = 2_000_000 + Math.floor(Math.random() * 1e6);
    mockBiometricInfo = DEFAULT_BIOMETRIC_LABEL;
    mockUnlock.mockResolvedValue({ ok: true });
  });

  it("warm session with cached passphrase auto-unlocks directly without a legacy Set-PIN screen", async () => {
    const kek = kekMock("pin", { cached: true });
    await renderWithServices(<LockScreen />, mockAppServices({ kekManager: kek as never }));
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
    await renderWithServices(<LockScreen />, mockAppServices({ kekManager: kekMock("pin") as never }));
    await user.press(await screen.findByTestId("lock-toggle-input-mode"));
    await waitFor(() => expect(screen.getByTestId("lock-pin-input")).toBeTruthy());
    await user.type(screen.getByTestId("lock-pin-input"), pin);
    await user.press(screen.getByTestId("pin-unlock-button"));
    await waitFor(() => expect(mockUnlock).toHaveBeenCalledTimes(1));
    expect(new TextDecoder().decode(seenBytes!)).toBe(pin);
    expect(screen.getByTestId("lock-pin-input").props.value).toBe("");
  });
});

describe("LockScreen biometric unlock flows & guards (N4-23)", () => {
  let alertSpy: jest.SpyInstance;

  beforeEach(() => {
    mockUnlock.mockReset();
    mockLockEpoch = 3_000_000 + Math.floor(Math.random() * 1e6);
    mockBiometricInfo = DEFAULT_BIOMETRIC_LABEL;
    alertSpy = jest.spyOn(Alert, "alert").mockImplementation(() => undefined);
  });

  afterEach(() => {
    alertSpy.mockRestore();
  });

  it("manual biometric button tap in default keypad mode unlocks and routes to chats", async () => {
    mockUnlock
      .mockResolvedValueOnce({ ok: false, code: "USER_CANCEL" })
      .mockResolvedValueOnce({ ok: true });
    const services = mockAppServices({ kekManager: kekMock("pin_biometric") as never });
    const user = userEvent.setup();
    await renderWithServices(<LockScreen />, services);

    await waitFor(() => expect(mockUnlock).toHaveBeenCalledTimes(1));
    expect(expoRouter.useRouter().replace).not.toHaveBeenCalled();

    await user.press(screen.getByTestId("biometric-unlock-button"));

    await waitFor(() => {
      expect(mockUnlock).toHaveBeenCalledTimes(2);
      expect(mockUnlock).toHaveBeenNthCalledWith(2, undefined);
      expect(expoRouter.useRouter().replace).toHaveBeenCalledWith("/(tabs)/chats");
    });
  });

  it("manual biometric button tap in passphrase mode unlocks and routes to chats", async () => {
    mockUnlock
      .mockResolvedValueOnce({ ok: false, code: "USER_CANCEL" })
      .mockResolvedValueOnce({ ok: true });
    const services = mockAppServices({ kekManager: kekMock("pin_biometric") as never });
    const user = userEvent.setup();
    await renderWithServices(<LockScreen />, services);

    await waitFor(() => expect(mockUnlock).toHaveBeenCalledTimes(1));

    await user.press(screen.getByTestId("lock-toggle-input-mode"));
    await waitFor(() => expect(screen.getByTestId("lock-pin-input")).toBeTruthy());

    await user.press(screen.getByTestId("biometric-unlock-button"));

    await waitFor(() => {
      expect(mockUnlock).toHaveBeenCalledTimes(2);
      expect(mockUnlock).toHaveBeenNthCalledWith(2, undefined);
      expect(expoRouter.useRouter().replace).toHaveBeenCalledWith("/(tabs)/chats");
    });
  });

  it("USER_CANCEL stays on lock screen without alert and allows both biometric retry and PIN fallback", async () => {
    let seenPin: Uint8Array | null = null;
    mockUnlock
      .mockResolvedValueOnce({ ok: false, code: "USER_CANCEL" })
      .mockResolvedValueOnce({ ok: false, code: "USER_CANCEL" })
      .mockImplementationOnce(async (arg?: unknown) => {
        if (arg instanceof Uint8Array) seenPin = Uint8Array.from(arg);
        return { ok: true };
      });
    const services = mockAppServices({ kekManager: kekMock("pin_biometric") as never });
    const user = userEvent.setup();
    await renderWithServices(<LockScreen />, services);

    await waitFor(() => expect(mockUnlock).toHaveBeenCalledTimes(1));
    expect(alertSpy).not.toHaveBeenCalled();
    expect(expoRouter.useRouter().replace).not.toHaveBeenCalled();
    expect(screen.getByTestId("lock-screen")).toBeTruthy();

    // Retry biometric once more; still USER_CANCEL -> still silent and enabled.
    await user.press(screen.getByTestId("biometric-unlock-button"));
    await waitFor(() => expect(mockUnlock).toHaveBeenCalledTimes(2));
    expect(alertSpy).not.toHaveBeenCalled();
    expect(expoRouter.useRouter().replace).not.toHaveBeenCalled();

    // Fall back to PIN unlock.
    await enterDigits(user, "13572468");
    await user.press(screen.getByTestId("pin-unlock-button"));
    await waitFor(() => {
      expect(mockUnlock).toHaveBeenCalledTimes(3);
      expect(new TextDecoder().decode(seenPin!)).toBe("13572468");
      expect(expoRouter.useRouter().replace).toHaveBeenCalledWith("/(tabs)/chats");
    });
  });

  it("shows NOT_ENROLLED alert and keeps PIN fallback working", async () => {
    let seenPin: Uint8Array | null = null;
    mockUnlock
      .mockResolvedValueOnce({ ok: false, code: "NOT_ENROLLED" })
      .mockImplementationOnce(async (arg?: unknown) => {
        if (arg instanceof Uint8Array) seenPin = Uint8Array.from(arg);
        return { ok: true };
      });
    const services = mockAppServices({ kekManager: kekMock("pin_biometric") as never });
    const user = userEvent.setup();
    await renderWithServices(<LockScreen />, services);

    await waitFor(() => {
      expect(alertSpy).toHaveBeenCalledWith(
        "Biometrics not set up",
        messageForAppAuthCode("NOT_ENROLLED"),
      );
    });
    expect(expoRouter.useRouter().replace).not.toHaveBeenCalled();

    await enterDigits(user, "99887766");
    await user.press(screen.getByTestId("pin-unlock-button"));
    await waitFor(() => {
      expect(new TextDecoder().decode(seenPin!)).toBe("99887766");
      expect(expoRouter.useRouter().replace).toHaveBeenCalledWith("/(tabs)/chats");
    });
  });

  it("uses detected biometric label in STRONG_BIOMETRIC_REQUIRED alert and allows PIN fallback", async () => {
    // Touch ID is never the platform default (ios -> Face ID, android -> Fingerprint),
    // proving LockScreen forwards biometric.capitalized to showUnlockAlert.
    mockBiometricInfo = {
      kind: "touch_id",
      label: "Touch ID",
      capitalized: "Touch ID",
    };
    let seenPin: Uint8Array | null = null;
    mockUnlock
      .mockResolvedValueOnce({ ok: false, code: "STRONG_BIOMETRIC_REQUIRED" })
      .mockImplementationOnce(async (arg?: unknown) => {
        if (arg instanceof Uint8Array) seenPin = Uint8Array.from(arg);
        return { ok: true };
      });
    const services = mockAppServices({ kekManager: kekMock("pin_biometric") as never });
    const user = userEvent.setup();
    await renderWithServices(<LockScreen />, services);

    await waitFor(() => {
      expect(alertSpy).toHaveBeenCalledWith(
        "Touch ID required",
        messageForAppAuthCode("STRONG_BIOMETRIC_REQUIRED"),
      );
    });
    expect(expoRouter.useRouter().replace).not.toHaveBeenCalled();

    await enterDigits(user, "11223344");
    await user.press(screen.getByTestId("pin-unlock-button"));
    await waitFor(() => {
      expect(new TextDecoder().decode(seenPin!)).toBe("11223344");
      expect(expoRouter.useRouter().replace).toHaveBeenCalledWith("/(tabs)/chats");
    });
  });

  it("uses Face ID label in STRONG_BIOMETRIC_REQUIRED alert when detected sensor is Face ID", async () => {
    mockBiometricInfo = {
      kind: "face_id",
      label: "Face ID",
      capitalized: "Face ID",
    };
    mockUnlock.mockResolvedValueOnce({ ok: false, code: "STRONG_BIOMETRIC_REQUIRED" });
    const services = mockAppServices({ kekManager: kekMock("pin_biometric") as never });
    await renderWithServices(<LockScreen />, services);

    await waitFor(() => {
      expect(alertSpy).toHaveBeenCalledWith(
        "Face ID required",
        messageForAppAuthCode("STRONG_BIOMETRIC_REQUIRED"),
      );
    });
  });

  it("ignores overlapping biometric taps and PIN submits while an unlock is in flight, then allows retry once settled", async () => {
    let releaseFirst!: (v: { ok: false; code: "USER_CANCEL" }) => void;
    const firstPending = new Promise<{ ok: false; code: "USER_CANCEL" }>((resolve) => {
      releaseFirst = resolve;
    });
    mockUnlock
      .mockImplementationOnce(() => firstPending)
      .mockResolvedValueOnce({ ok: true });

    const services = mockAppServices({ kekManager: kekMock("pin_biometric") as never });
    const user = userEvent.setup();
    await renderWithServices(<LockScreen />, services);

    await waitFor(() => expect(mockUnlock).toHaveBeenCalledTimes(1));

    // Attempt overlapping biometric taps (both via userEvent and direct onPress to hit unlockInFlightRef directly).
    const bioBtn = screen.getByTestId("biometric-unlock-button");
    await user.press(bioBtn);
    await act(async () => {
      bioBtn.props.onPress?.();
    });

    // Attempt PIN submit while biometric unlock is still in flight.
    const submitBtn = screen.getByTestId("pin-unlock-button");
    await user.press(submitBtn);
    await act(async () => {
      submitBtn.props.onPress?.();
    });

    expect(mockUnlock).toHaveBeenCalledTimes(1);

    // Settle the first unlock; a subsequent biometric tap must now go through.
    await act(async () => {
      releaseFirst({ ok: false, code: "USER_CANCEL" });
    });
    await waitFor(() => {
      expect(screen.getByTestId("biometric-unlock-button").props.accessibilityState?.disabled).toBeFalsy();
    });

    await user.press(screen.getByTestId("biometric-unlock-button"));
    await waitFor(() => {
      expect(mockUnlock).toHaveBeenCalledTimes(2);
      expect(expoRouter.useRouter().replace).toHaveBeenCalledWith("/(tabs)/chats");
    });
  });
});
