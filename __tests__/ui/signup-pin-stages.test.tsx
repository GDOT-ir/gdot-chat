/**
 * Per-stage progress text on the signup PIN screen. registration.ts is mocked (its stage order is
 * covered in Vitest); account-flows forwarding and the screen are real. Fresh fixtures per test.
 */
import React from "react";
import { Alert } from "react-native";
import { act, screen, userEvent, waitFor } from "@testing-library/react-native";

import SetAppPinScreen from "@/app/(auth)/set-app-pin";
import { peekPendingAppPinAuth, setPendingAppPinAuth, takePendingAppPinAuth } from "@/lib/auth/pending-app-pin-auth";
import type { RegistrationStageListener } from "@/lib/auth/registration-progress";
import { mockAppServices, randomId, renderWithServices } from "./helpers";

const mockRegister = jest.fn();
const mockRecover = jest.fn();
jest.mock("@/lib/auth/registration", () => ({
  registerUser: (...a: unknown[]) => mockRegister(...a),
  recoverOnThisPhone: (...a: unknown[]) => mockRecover(...a),
  signInOnThisPhone: jest.fn(),
}));
jest.mock("@/lib/providers/auth-provider", () => ({
  useAuth: () => ({ refresh: jest.fn(async () => undefined), isLoggedIn: false, isLoading: false, signOut: jest.fn(async () => undefined) }),
}));
jest.mock("@/lib/identity/app-hardware-keys", () => ({ setScreenCaptureBlocked: jest.fn() }));

const router = (jest.requireMock("expo-router") as { useRouter: () => { replace: jest.Mock } }).useRouter();
let alertSpy: jest.SpyInstance;

beforeEach(() => {
  takePendingAppPinAuth();
  mockRegister.mockReset();
  mockRecover.mockReset();
  router.replace.mockClear();
  alertSpy = jest.spyOn(Alert, "alert").mockImplementation(() => undefined);
});
afterEach(() => alertSpy.mockRestore());

/** A controllable in-flight registration. */
function controlled(mock: jest.Mock) {
  const run = {} as { stage: RegistrationStageListener; resolve: () => void; reject: (e: unknown) => void };
  mock.mockImplementationOnce((p: { onStage: RegistrationStageListener }) => {
    run.stage = p.onStage;
    return new Promise<void>((resolve, reject) => {
      run.resolve = resolve;
      run.reject = reject;
    });
  });
  return run;
}

async function start(kind: "register" | "recover" = "register") {
  const recoveryEntropy = crypto.getRandomValues(new Uint8Array(32));
  setPendingAppPinAuth(
    kind === "register"
      ? { kind, username: randomId("u"), deviceName: "Phone", recoveryEntropy }
      : { kind, recoveryEntropy, passphrase: "", deviceName: "Phone" },
  );
  const services = mockAppServices();
  (services.kekManager.hasKek as jest.Mock).mockResolvedValue(false);
  await renderWithServices(<SetAppPinScreen />, services);
  const user = userEvent.setup();
  const pin = `pin_${randomId("x")}`;
  await user.type(await screen.findByTestId("set-pin-input"), pin);
  await user.type(screen.getByTestId("set-pin-confirm-input"), pin);
  await user.press(screen.getByText("Continue"));
  return user;
}

async function expectStage(label: string) {
  expect(await screen.findByText(label)).toBeTruthy();
  expect(screen.getByLabelText(label)).toBeTruthy();
}

describe("signup PIN progress stages", () => {
  it("walks through every stage and then opens Chats", async () => {
    const run = controlled(mockRegister);
    await start();
    await expectStage("Securing your PIN…");
    await waitFor(() => expect(run.stage).toBeDefined());
    await act(async () => run.stage("creating-keys"));
    await expectStage("Creating your keys…");
    expect(screen.queryByText("Securing your PIN…")).toBeNull();
    await act(async () => run.stage("registering-account"));
    await expectStage("Registering account…");
    expect(router.replace).not.toHaveBeenCalled();
    await act(async () => run.resolve());
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/(tabs)/chats"));
  });

  it("shows the same stages during recovery", async () => {
    const run = controlled(mockRecover);
    await start("recover");
    await waitFor(() => expect(run.stage).toBeDefined());
    await act(async () => run.stage("creating-keys"));
    await expectStage("Creating your keys…");
    await act(async () => run.resolve());
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/backup-restore?fresh=1"));
  });

  it("reports a failure and restarts from the first stage on retry", async () => {
    const run = controlled(mockRegister);
    const user = await start();
    await waitFor(() => expect(run.stage).toBeDefined());
    await act(async () => run.stage("registering-account"));
    await act(async () => run.reject(new Error("network down")));
    await waitFor(() => expect(alertSpy).toHaveBeenCalledWith("Registration failed", "network down"));
    expect(peekPendingAppPinAuth()).not.toBeNull();
    expect(router.replace).not.toHaveBeenCalled();

    const retry = controlled(mockRegister);
    await user.press(await screen.findByText("Continue"));
    await expectStage("Securing your PIN…");
    await waitFor(() => expect(retry.resolve).toBeDefined());
    await act(async () => retry.resolve());
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/(tabs)/chats"));
  });

  it("sends a taken username back to the register screen", async () => {
    const run = controlled(mockRegister);
    await start();
    await waitFor(() => expect(run.stage).toBeDefined());
    await act(async () => run.stage("registering-account"));
    await act(async () => run.reject(Object.assign(new Error("taken"), { status: 409 })));
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/(auth)/register"));
    expect(alertSpy).toHaveBeenCalledWith("Registration failed", expect.stringMatching(/taken/));
  });
});
