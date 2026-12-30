/**
 * Auth screens (Phase 1 step 7): no password anywhere.
 *  - Register: username → 24-word recovery code → finish (app lock: biometric or app PIN → account).
 *  - Login: chooser ("Sign in on this phone" when an account is here; Link / Recover = coming next).
 *  - Set app PIN: still creates / unlocks the KEK (the app lock is unchanged).
 * registration.ts is mocked (covered by vitest unit + E2E suites); routing and hand-offs are real.
 */
import React from "react";
import { Alert } from "react-native";
import { screen, userEvent, waitFor } from "@testing-library/react-native";

import FinishRegistrationScreen from "@/app/(auth)/finish-registration";
import LoginScreen from "@/app/(auth)/login";
import RecoveryCodeScreen from "@/app/(auth)/recovery-code";
import RegisterScreen from "@/app/(auth)/register";
import SetAppPinScreen from "@/app/(auth)/set-app-pin";
import { AppAuthError } from "@/lib/auth/app-auth-error";
import {
  peekPendingAppPinAuth,
  setPendingAppPinAuth,
  takePendingAppPinAuth,
} from "@/lib/auth/pending-app-pin-auth";
import {
  clearPendingRegistration,
  peekPendingRegistration,
  setPendingRegistration,
} from "@/lib/auth/pending-registration";
import { clearPendingRecoverySetup, peekPendingRecoverySetup } from "@/lib/identity/pending-recovery-code";
import { entropyToWords, generateRecoveryEntropy } from "@/lib/identity/recovery-code";
import { mockAppServices, randomId, renderWithServices } from "./helpers";

jest.mock("@/lib/providers/auth-provider", () => ({
  useAuth: () => ({
    refresh: jest.fn(async () => undefined),
    isLoggedIn: false,
    isLoading: false,
    signOut: jest.fn(async () => undefined),
  }),
}));
jest.mock("@/lib/identity/app-hardware-keys", () => ({ setScreenCaptureBlocked: jest.fn() }));

const mockRegisterUser = jest.fn();
const mockSignIn = jest.fn();
jest.mock("@/lib/auth/registration", () => ({
  registerUser: (...args: unknown[]) => mockRegisterUser(...args),
  signInOnThisPhone: (...args: unknown[]) => mockSignIn(...args),
}));

const expoRouter = jest.requireMock("expo-router") as {
  useRouter: () => { replace: jest.Mock; push: jest.Mock };
};

class FakeApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

const authResult = () => ({
  accessToken: `a.${randomId("a")}`,
  refreshToken: `r.${randomId("r")}`,
  accessTokenExpiresAt: new Date(Date.now() + 600_000).toISOString(),
  userId: randomId("u"),
  deviceId: randomId("d"),
});

function servicesWithKek(hasKek: boolean, mode: "pin" | "pin_biometric" | "biometric_only" = "pin") {
  const services = mockAppServices();
  (services.kekManager.hasKek as jest.Mock).mockResolvedValue(hasKek);
  (services.kekManager.getLockMode as jest.Mock).mockResolvedValue(hasKek ? mode : "none");
  return services;
}

let alertSpy: jest.SpyInstance;

beforeEach(() => {
  mockRegisterUser.mockReset();
  mockSignIn.mockReset();
  takePendingAppPinAuth();
  clearPendingRegistration();
  clearPendingRecoverySetup();
  alertSpy = jest.spyOn(Alert, "alert").mockImplementation(() => undefined);
});

afterEach(() => alertSpy.mockRestore());

describe("Login chooser", () => {
  it("an account on this phone: 'Sign in on this phone' unlocks it and routes to /lock", async () => {
    mockSignIn.mockResolvedValue(authResult());
    const services = servicesWithKek(true, "pin_biometric");
    const user = userEvent.setup();
    await renderWithServices(<LoginScreen />, services);
    await user.press(await screen.findByText("Sign in on this phone"));
    await waitFor(() => {
      expect(mockSignIn).toHaveBeenCalledWith(expect.objectContaining({ kekManager: services.kekManager, appPin: undefined }));
      expect(expoRouter.useRouter().replace).toHaveBeenCalledWith("/lock");
    });
    expect(screen.queryByPlaceholderText(/password/i)).toBeNull();
  });

  it("PIN-locked phone: hands off to the app-PIN screen (kind signin)", async () => {
    mockSignIn.mockRejectedValue(new AppAuthError("PIN_REQUIRED"));
    const user = userEvent.setup();
    await renderWithServices(<LoginScreen />, servicesWithKek(true));
    await user.press(await screen.findByText("Sign in on this phone"));
    await waitFor(() => expect(expoRouter.useRouter().push).toHaveBeenCalledWith("/(auth)/set-app-pin"));
    expect(peekPendingAppPinAuth()).toEqual({ kind: "signin" });
  });

  it("a removed device sees the server's refusal", async () => {
    const err = Object.assign(new Error("Your account no longer accepts this phone"), { code: "DEVICE_NOT_ACCEPTED" });
    mockSignIn.mockRejectedValue(err);
    const user = userEvent.setup();
    await renderWithServices(<LoginScreen />, servicesWithKek(true));
    await user.press(await screen.findByText("Sign in on this phone"));
    await waitFor(() => expect(alertSpy).toHaveBeenCalledWith("Sign-in failed", err.message));
    expect(expoRouter.useRouter().replace).not.toHaveBeenCalledWith("/lock");
  });

  it("no account here: no sign-in button; link opens the link screen; recover opens the recovery-code entry; create account opens register", async () => {
    const user = userEvent.setup();
    await renderWithServices(<LoginScreen />, servicesWithKek(false));
    await screen.findByText("Link to an existing device");
    expect(screen.queryByText("Sign in on this phone")).toBeNull();
    await user.press(screen.getByText("Link to an existing device"));
    expect(expoRouter.useRouter().push).toHaveBeenCalledWith("/(auth)/link-device");
    await user.press(screen.getByText("Recover with recovery code"));
    expect(expoRouter.useRouter().push).toHaveBeenCalledWith("/(auth)/enter-recovery-code?mode=recover");
    await user.press(screen.getByText("Create account"));
    expect(expoRouter.useRouter().push).toHaveBeenCalledWith("/(auth)/register");
    expect(mockSignIn).not.toHaveBeenCalled();
  });
});

describe("Register (username → recovery code → finish)", () => {
  it("asks only for a username, then shows a fresh recovery code", async () => {
    const username = `user_${randomId("u")}`.slice(0, 30);
    const user = userEvent.setup();
    await renderWithServices(<RegisterScreen />, mockAppServices());
    expect(screen.queryByPlaceholderText(/password/i)).toBeNull();
    await user.type(screen.getByPlaceholderText("Username"), username);
    await user.press(screen.getByText("Continue"));
    await waitFor(() => expect(expoRouter.useRouter().push).toHaveBeenCalledWith("/(auth)/recovery-code"));
    const reg = peekPendingRegistration()!;
    // Device name defaults to the phone model (expo-device).
    expect(reg.deviceName).toBe("Test Phone 9");
    const setup = peekPendingRecoverySetup()!;
    expect(reg.username).toBe(username);
    expect(reg.codeConfirmed).toBe(false);
    expect(setup.next).toBe("/(auth)/finish-registration");
    // The screen gets its own copy (it zeroises it); registration keeps the original.
    expect(setup.entropy).toEqual(reg.recoveryEntropy);
    expect(setup.entropy).not.toBe(reg.recoveryEntropy);
    expect(mockRegisterUser).not.toHaveBeenCalled();
  });

  it("rejects an empty username without navigating", async () => {
    const user = userEvent.setup();
    await renderWithServices(<RegisterScreen />, mockAppServices());
    await user.press(screen.getByText("Continue"));
    expect(alertSpy).toHaveBeenCalledWith("Choose a username", expect.any(String));
    expect(expoRouter.useRouter().push).not.toHaveBeenCalled();
  });

  it("after the code was confirmed, a new username keeps the same recovery code", async () => {
    const entropy = generateRecoveryEntropy();
    setPendingRegistration({ username: "taken", deviceName: "Mobile", recoveryEntropy: entropy, codeConfirmed: true });
    const user = userEvent.setup();
    await renderWithServices(<RegisterScreen />, mockAppServices());
    await user.clear(screen.getByPlaceholderText("Username"));
    await user.type(screen.getByPlaceholderText("Username"), "free_name");
    await user.press(screen.getByText("Continue"));
    await waitFor(() => expect(expoRouter.useRouter().replace).toHaveBeenCalledWith("/(auth)/finish-registration"));
    expect(peekPendingRegistration()).toMatchObject({ username: "free_name", recoveryEntropy: entropy });
    expect(peekPendingRecoverySetup()).toBeNull();
  });

  it("full flow: the words shown are the ones the account is created from (and are wiped after)", async () => {
    let seen: Uint8Array | null = null;
    mockRegisterUser.mockImplementation(async (p: { recoveryEntropy: Uint8Array }) => {
      seen = p.recoveryEntropy.slice();
      return authResult();
    });
    const user = userEvent.setup();
    const services = mockAppServices();
    const reg = await renderWithServices(<RegisterScreen />, services);
    await user.type(screen.getByPlaceholderText("Username"), "flow_user");
    await user.press(screen.getByText("Continue"));
    await waitFor(() => expect(peekPendingRecoverySetup()).not.toBeNull());
    await reg.unmount();

    const shown = entropyToWords(peekPendingRecoverySetup()!.entropy);
    const code = await renderWithServices(<RecoveryCodeScreen />, services);
    await user.press(screen.getByText("I wrote it down"));
    for (let i = 1; i <= 24; i++) {
      const field = screen.queryByPlaceholderText(`Word #${i}`);
      if (field) await user.type(field, shown[i - 1]!);
    }
    await user.press(screen.getByText("Confirm"));
    expect(expoRouter.useRouter().replace).toHaveBeenCalledWith("/(auth)/finish-registration");
    await code.unmount();

    await renderWithServices(<FinishRegistrationScreen />, services);
    await waitFor(() => expect(expoRouter.useRouter().replace).toHaveBeenCalledWith("/lock"));
    const args = mockRegisterUser.mock.calls[0][0];
    expect(args.username).toBe("flow_user");
    expect(entropyToWords(seen!)).toEqual(shown);
    expect((args.recoveryEntropy as Uint8Array).every((b) => b === 0)).toBe(true);
    expect(args.appPin).toBeUndefined();
    expect(args).not.toHaveProperty("password");
    expect(peekPendingRegistration()).toBeNull();
  });
});

describe("Register: username pre-check before the 24 words (round 5)", () => {
  it("a taken username is refused BEFORE any recovery code is generated", async () => {
    const services = mockAppServices();
    const name = `taken_${randomId("t")}`.slice(0, 28);
    (services.accountsApi.usernameAvailable as jest.Mock).mockResolvedValue({ username: name, available: false, reason: "taken" });
    const user = userEvent.setup();
    await renderWithServices(<RegisterScreen />, services);
    await user.type(screen.getByPlaceholderText("Username"), name);
    await user.press(screen.getByText("Continue"));
    await waitFor(() => expect(alertSpy).toHaveBeenCalledWith("Username taken", expect.stringContaining(name)));
    expect(services.accountsApi.usernameAvailable).toHaveBeenCalledWith(name);
    expect(peekPendingRecoverySetup()).toBeNull();
    expect(peekPendingRegistration()).toBeNull();
    expect(expoRouter.useRouter().push).not.toHaveBeenCalled();
  });

  it("rate limited / offline: explains and stays on the username", async () => {
    const services = mockAppServices();
    (services.accountsApi.usernameAvailable as jest.Mock).mockRejectedValue(Object.assign(new Error("slow down"), { status: 429 }));
    const user = userEvent.setup();
    await renderWithServices(<RegisterScreen />, services);
    await user.type(screen.getByPlaceholderText("Username"), `rl_${randomId("r")}`.slice(0, 20));
    await user.press(screen.getByText("Continue"));
    await waitFor(() => expect(alertSpy).toHaveBeenCalledWith("Could not check the username", expect.stringMatching(/Too many tries/)));
    expect(peekPendingRecoverySetup()).toBeNull();
  });

  it("a free username continues to the recovery code", async () => {
    const services = mockAppServices();
    const user = userEvent.setup();
    await renderWithServices(<RegisterScreen />, services);
    await user.type(screen.getByPlaceholderText("Username"), `ok_${randomId("o")}`.slice(0, 20));
    await user.press(screen.getByText("Continue"));
    await waitFor(() => expect(expoRouter.useRouter().push).toHaveBeenCalledWith("/(auth)/recovery-code"));
  });
});

describe("Finish registration", () => {
  function pending() {
    const entropy = generateRecoveryEntropy();
    setPendingRegistration({ username: `u_${randomId("u")}`.slice(0, 20), deviceName: "Mobile", recoveryEntropy: entropy, codeConfirmed: false });
    return { entropy: entropy.slice() };
  }

  it("no strong biometric: hands the registration (with the code) to the app-PIN screen", async () => {
    const { entropy } = pending();
    mockRegisterUser.mockRejectedValue(new AppAuthError("NOT_ENROLLED"));
    await renderWithServices(<FinishRegistrationScreen />, mockAppServices());
    await waitFor(() => expect(expoRouter.useRouter().replace).toHaveBeenCalledWith("/(auth)/set-app-pin"));
    const handoff = peekPendingAppPinAuth();
    expect(handoff?.kind).toBe("register");
    expect(handoff?.kind === "register" && handoff.recoveryEntropy).toEqual(entropy);
    expect(peekPendingRegistration()?.codeConfirmed).toBe(true);
  });

  it("username taken: explains, keeps the code, and offers another username", async () => {
    const { entropy } = pending();
    mockRegisterUser.mockRejectedValue(new FakeApiError("Username already taken", 409));
    const user = userEvent.setup();
    await renderWithServices(<FinishRegistrationScreen />, mockAppServices());
    await screen.findByText(/That username is taken/);
    await user.press(screen.getByText("Choose another username"));
    expect(expoRouter.useRouter().replace).toHaveBeenCalledWith("/(auth)/register");
    expect(peekPendingRegistration()).toMatchObject({ recoveryEntropy: entropy, codeConfirmed: true });
  });

  it("a network error can be retried", async () => {
    pending();
    mockRegisterUser.mockRejectedValueOnce(new Error("Cannot reach API")).mockResolvedValueOnce(authResult());
    const user = userEvent.setup();
    await renderWithServices(<FinishRegistrationScreen />, mockAppServices());
    await screen.findByText(/Cannot reach API/);
    await user.press(screen.getByText("Try again"));
    await waitFor(() => expect(expoRouter.useRouter().replace).toHaveBeenCalledWith("/lock"));
    expect(mockRegisterUser).toHaveBeenCalledTimes(2);
  });

  it("without a registration in progress, goes back to register", async () => {
    await renderWithServices(<FinishRegistrationScreen />, mockAppServices());
    await waitFor(() => expect(expoRouter.useRouter().replace).toHaveBeenCalledWith("/(auth)/register"));
    expect(mockRegisterUser).not.toHaveBeenCalled();
  });
});

describe("Set app PIN (required for everyone; fingerprint optional)", () => {
  async function registerVia(services: ReturnType<typeof servicesWithKek>, pin = `pin_${randomId("x")}`) {
    const user = userEvent.setup();
    const { unmount } = await renderWithServices(<SetAppPinScreen />, services);
    await screen.findByText("Set PIN or password");
    await user.type(screen.getByPlaceholderText(/(App PIN|PIN or password) \(min/i), pin);
    await user.type(screen.getByPlaceholderText(/Confirm PIN or password/i), pin);
    // A single test may register more than once; wait for the call triggered by this submission.
    const previousCalls = mockRegisterUser.mock.calls.length;
    await user.press(screen.getByText("Continue"));
    await waitFor(() => expect(mockRegisterUser).toHaveBeenCalledTimes(previousCalls + 1));
    return { pin, args: mockRegisterUser.mock.calls[previousCalls][0], unmount };
  }

  it("never shows the inline fingerprint switch; biometrics stay off at creation", async () => {
    setPendingAppPinAuth({ kind: "register", username: randomId("bio"), deviceName: "Mobile", recoveryEntropy: generateRecoveryEntropy() });
    mockRegisterUser.mockResolvedValue(authResult());
    const services = servicesWithKek(false);
    (services.kekManager.canUseBiometric as jest.Mock).mockResolvedValue(true);
    const { pin, args } = await registerVia(services);
    expect(screen.queryByTestId("enable-biometric-switch")).toBeNull();
    expect(screen.queryByText(/Also unlock with/i)).toBeNull();
    expect(args).toMatchObject({ appPin: pin, enableBiometric: false });
  });

  it("strong biometric available: after setup offers the optional biometrics step before Chats", async () => {
    setPendingAppPinAuth({ kind: "register", username: randomId("bio2"), deviceName: "Mobile", recoveryEntropy: generateRecoveryEntropy() });
    mockRegisterUser.mockResolvedValue(authResult());
    const services = servicesWithKek(false);
    (services.kekManager.canUseBiometric as jest.Mock).mockResolvedValue(true);
    await registerVia(services);
    await waitFor(() =>
      expect(expoRouter.useRouter().replace).toHaveBeenCalledWith(
        `/enable-biometrics?next=${encodeURIComponent("/(tabs)/chats")}`,
      ),
    );
    expect(expoRouter.useRouter().replace).not.toHaveBeenCalledWith("/lock");
  });

  it("no strong biometric: goes straight to Chats and never through /lock", async () => {
    setPendingAppPinAuth({ kind: "register", username: randomId("nob"), deviceName: "Mobile", recoveryEntropy: generateRecoveryEntropy() });
    mockRegisterUser.mockResolvedValue(authResult());
    const services = servicesWithKek(false);
    (services.kekManager.canUseBiometric as jest.Mock).mockResolvedValue(false);
    const { args } = await registerVia(services);
    expect(args).toMatchObject({ enableBiometric: false });
    await waitFor(() => expect(expoRouter.useRouter().replace).toHaveBeenCalledWith("/(tabs)/chats"));
    expect(expoRouter.useRouter().replace).not.toHaveBeenCalledWith("/lock");
  });

  it("saves the detected secret kind: digits → pin, letters → passphrase", async () => {
    const prefs = require("@/lib/session/lock-prefs") as typeof import("@/lib/session/lock-prefs");
    const saveSpy = jest.spyOn(prefs, "saveSecretKind").mockResolvedValue(undefined);
    try {
      setPendingAppPinAuth({ kind: "register", username: randomId("kind"), deviceName: "Mobile", recoveryEntropy: generateRecoveryEntropy() });
      mockRegisterUser.mockResolvedValue(authResult());
      const first = await registerVia(servicesWithKek(false), "48264826");
      await waitFor(() => expect(saveSpy).toHaveBeenCalledWith("pin"));
      // Let the first registration finish navigating before starting the second one.
      await waitFor(() => expect(expoRouter.useRouter().replace).toHaveBeenCalledWith("/(tabs)/chats"));
      await first.unmount();
      expoRouter.useRouter().replace.mockClear();
      takePendingAppPinAuth();
      setPendingAppPinAuth({ kind: "register", username: randomId("kind2"), deviceName: "Mobile", recoveryEntropy: generateRecoveryEntropy() });
      const second = await registerVia(servicesWithKek(false), "letters-pass");
      await waitFor(() => expect(saveSpy).toHaveBeenCalledWith("passphrase"));
      await waitFor(() => expect(expoRouter.useRouter().replace).toHaveBeenCalledWith("/(tabs)/chats"));
      expect(saveSpy.mock.calls).toEqual([["pin"], ["passphrase"]]);
      expect(mockRegisterUser).toHaveBeenCalledTimes(2);
      expect(first.args).toMatchObject({ appPin: "48264826" });
      expect(second.args).toMatchObject({ appPin: "letters-pass" });
    } finally {
      saveSpy.mockRestore();
    }
  });

  it("registration: choose a PIN → account created with that PIN; the code copy is wiped", async () => {
    const entropy = generateRecoveryEntropy();
    const copy = entropy.slice();
    setPendingRegistration({ username: "pin_user", deviceName: "Mobile", recoveryEntropy: entropy.slice(), codeConfirmed: true });
    setPendingAppPinAuth({ kind: "register", username: "pin_user", deviceName: "Mobile", recoveryEntropy: copy });
    mockRegisterUser.mockResolvedValue(authResult());
    const pin = `pin_${randomId("x")}`;
    const user = userEvent.setup();
    await renderWithServices(<SetAppPinScreen />, servicesWithKek(false));
    await screen.findByText("Set PIN or password");
    await user.type(screen.getByPlaceholderText(/(App PIN|PIN or password) \(min/i), pin);
    await user.type(screen.getByPlaceholderText(/Confirm PIN or password/i), pin);
    await user.press(screen.getByText("Continue"));
    await waitFor(() => expect(expoRouter.useRouter().replace).toHaveBeenCalledWith("/(tabs)/chats"));
    const args = mockRegisterUser.mock.calls[0][0];
    expect(args).toMatchObject({ username: "pin_user", appPin: pin });
    expect(args).not.toHaveProperty("password");
    expect(copy.every((b) => b === 0)).toBe(true);
    expect(peekPendingRegistration()).toBeNull();
  });

  it("shows the 'Securing your PIN' progress state while registration runs", async () => {
    setPendingAppPinAuth({ kind: "register", username: "slow", deviceName: "Mobile", recoveryEntropy: generateRecoveryEntropy() });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    mockRegisterUser.mockImplementation(async () => {
      await gate;
      return authResult();
    });
    const pin = `pin_${randomId("x")}`;
    const user = userEvent.setup();
    await renderWithServices(<SetAppPinScreen />, servicesWithKek(false));
    await screen.findByText("Set PIN or password");
    await user.type(screen.getByPlaceholderText(/(App PIN|PIN or password) \(min/i), pin);
    await user.type(screen.getByPlaceholderText(/Confirm PIN or password/i), pin);
    await user.press(screen.getByText("Continue"));
    expect(await screen.findByLabelText(/Securing your PIN/i)).toBeTruthy();
    release();
    await waitFor(() => expect(expoRouter.useRouter().replace).toHaveBeenCalledWith("/(tabs)/chats"));
  });

  it("mismatched PINs never reach registration", async () => {
    setPendingAppPinAuth({ kind: "register", username: "mm", deviceName: "Mobile", recoveryEntropy: generateRecoveryEntropy() });
    const user = userEvent.setup();
    await renderWithServices(<SetAppPinScreen />, servicesWithKek(false));
    await screen.findByText("Set PIN or password");
    await user.type(screen.getByPlaceholderText(/(App PIN|PIN or password) \(min/i), `pin_${randomId("a")}`);
    await user.type(screen.getByPlaceholderText(/Confirm PIN or password/i), `pin_${randomId("b")}`);
    await user.press(screen.getByText("Continue"));
    expect(alertSpy).toHaveBeenCalledWith("PIN or password mismatch", expect.any(String));
    expect(mockRegisterUser).not.toHaveBeenCalled();
    expect(peekPendingAppPinAuth()?.kind).toBe("register");
  });

  it("username taken after the PIN: back to the username, the code is kept", async () => {
    const entropy = generateRecoveryEntropy();
    setPendingRegistration({ username: "dup", deviceName: "Mobile", recoveryEntropy: entropy, codeConfirmed: true });
    setPendingAppPinAuth({ kind: "register", username: "dup", deviceName: "Mobile", recoveryEntropy: entropy.slice() });
    mockRegisterUser.mockRejectedValue(new FakeApiError("Username already taken", 409));
    const pin = `pin_${randomId("x")}`;
    const user = userEvent.setup();
    await renderWithServices(<SetAppPinScreen />, servicesWithKek(true));
    await screen.findByText("Enter app PIN");
    await user.type(screen.getByPlaceholderText(/(App PIN|PIN or password) \(min/i), pin);
    await user.press(screen.getByText("Unlock"));
    await waitFor(() => expect(expoRouter.useRouter().replace).toHaveBeenCalledWith("/(auth)/register"));
    expect(peekPendingRegistration()?.recoveryEntropy).toBe(entropy);
  });

  it("sign in on this phone: enter the existing app PIN → signed in", async () => {
    setPendingAppPinAuth({ kind: "signin" });
    mockSignIn.mockResolvedValue(authResult());
    const pin = `pin_${randomId("x")}`;
    const user = userEvent.setup();
    const services = servicesWithKek(true);
    await renderWithServices(<SetAppPinScreen />, services);
    await screen.findByText("Enter app PIN");
    expect(screen.queryByPlaceholderText(/Confirm PIN or password/i)).toBeNull();
    await user.type(screen.getByPlaceholderText(/(App PIN|PIN or password) \(min/i), pin);
    await user.press(screen.getByText("Unlock"));
    await waitFor(() => {
      expect(mockSignIn).toHaveBeenCalledWith(expect.objectContaining({ appPin: pin, kekManager: services.kekManager }));
      expect(expoRouter.useRouter().replace).toHaveBeenCalledWith("/lock");
    });
    expect(services.kekManager.createKek).not.toHaveBeenCalled();
  });

  it("a wrong PIN keeps the hand-off so the user can retry", async () => {
    setPendingAppPinAuth({ kind: "signin" });
    mockSignIn.mockRejectedValueOnce(new AppAuthError("PIN_INVALID")).mockResolvedValueOnce(authResult());
    const user = userEvent.setup();
    await renderWithServices(<SetAppPinScreen />, servicesWithKek(true));
    await screen.findByText("Enter app PIN");
    const field = screen.getByPlaceholderText(/(App PIN|PIN or password) \(min/i);
    await user.type(field, `pin_${randomId("x")}`);
    await user.press(screen.getByText("Unlock"));
    await waitFor(() => expect(alertSpy).toHaveBeenCalledWith("Sign-in failed", expect.any(String)));
    expect(peekPendingAppPinAuth()).toEqual({ kind: "signin" });
    const retryUnlock = await screen.findByText("Unlock");
    await user.press(retryUnlock);
    await waitFor(() => expect(expoRouter.useRouter().replace).toHaveBeenCalledWith("/lock"));
  });

  it("without a pending hand-off, goes back to login", async () => {
    await renderWithServices(<SetAppPinScreen />, servicesWithKek(true));
    await waitFor(() => expect(expoRouter.useRouter().replace).toHaveBeenCalledWith("/(auth)/login"));
  });
});
