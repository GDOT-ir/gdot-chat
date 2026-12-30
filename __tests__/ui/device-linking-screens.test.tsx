/**
 * Step 8 screens (QR device linking): new phone (link-device), existing phone (link-approve),
 * Devices (veto / remove / co-sign), the Chats banner and the Settings app-lock card.
 * The crypto + network flows are mocked here (covered by vitest unit + server E2E suites);
 * routing, inputs, choices and hand-offs are real.
 */
import React from "react";
import { createStore } from "zustand/vanilla";
import { Alert } from "react-native";
import { act, fireEvent, screen, userEvent, waitFor } from "@testing-library/react-native";

import LinkDeviceScreen from "@/app/(auth)/link-device";
import DevicesScreen from "@/app/devices";
import LinkApproveScreen from "@/app/link-approve";
import { AppLockCard } from "@/components/identity/app-lock-card";
import { AdvancedSection } from "@/components/settings/advanced-section";
import { DevicePendingBanner, devicePendingBannerText } from "@/components/identity/device-pending-banner";
import { RemovalCosignBanner, removalCosignBannerText } from "@/components/identity/removal-cosign-banner";
import { CLIENT_VERSION } from "@/lib/config";
import { entropyToWords, generateRecoveryEntropy } from "@/lib/identity/recovery-code";
import { EMPTY_DEVICE_LINK_STATE, mockAppServices, mockDeviceLinkService, mockRemovalCosignService, randomId, renderWithServices } from "./helpers";

const mockRefreshAuth = jest.fn(async () => undefined);
jest.mock("@/lib/providers/auth-provider", () => ({
  useAuth: () => ({ refresh: mockRefreshAuth, isLoggedIn: false, isLoading: false, signOut: jest.fn() }),
}));

const mockFlows = {
  startLinkWithServices: jest.fn(),
  pollLinkWithServices: jest.fn(),
  completeLinkWithServices: jest.fn(),
  approverDepsFromServices: jest.fn(async (..._a: unknown[]) => ({ deps: "approver" })),
  renameDeviceFromServices: jest.fn(async (..._a: unknown[]) => ({})),
  revokeDeviceFromServices: jest.fn(async (..._a: unknown[]) => ({})),
  rotateUskFromServices: jest.fn(async (..._a: unknown[]) => ({})),
};
jest.mock("@/lib/auth/link-flows", () => ({
  startLinkWithServices: (...a: unknown[]) => mockFlows.startLinkWithServices(...a),
  pollLinkWithServices: (...a: unknown[]) => mockFlows.pollLinkWithServices(...a),
  completeLinkWithServices: (...a: unknown[]) => mockFlows.completeLinkWithServices(...a),
  approverDepsFromServices: (...a: unknown[]) => mockFlows.approverDepsFromServices(...a),
  renameDeviceFromServices: (...a: unknown[]) => mockFlows.renameDeviceFromServices(...a),
  revokeDeviceFromServices: (...a: unknown[]) => mockFlows.revokeDeviceFromServices(...a),
  rotateUskFromServices: (...a: unknown[]) => mockFlows.rotateUskFromServices(...a),
}));

const mockLinking = {
  inspectLink: jest.fn(),
  approveLinkPending: jest.fn(),
  approveLinkWithMik: jest.fn(),
  startCosign: jest.fn(),
  checkCosignRequest: jest.fn(),
  cosignLink: jest.fn(),
  vetoDevice: jest.fn(),
  revokeDeviceWithMik: jest.fn(),
};
jest.mock("@/lib/identity/device-linking", () => {
  class DeviceLinkError extends Error {
    mockCode: string;
    code: string;
    constructor(mockCodeArg: string, message: string) {
      super(message);
      this.mockCode = mockCodeArg;
      this.code = mockCodeArg;
    }
  }
  return {
    DeviceLinkError,
    inspectLink: (...a: unknown[]) => mockLinking.inspectLink(...a),
    approveLinkPending: (...a: unknown[]) => mockLinking.approveLinkPending(...a),
    approveLinkWithMik: (...a: unknown[]) => mockLinking.approveLinkWithMik(...a),
    startCosign: (...a: unknown[]) => mockLinking.startCosign(...a),
    checkCosignRequest: (...a: unknown[]) => mockLinking.checkCosignRequest(...a),
    cosignLink: (...a: unknown[]) => mockLinking.cosignLink(...a),
    vetoDevice: (...a: unknown[]) => mockLinking.vetoDevice(...a),
    revokeDeviceWithMik: (...a: unknown[]) => mockLinking.revokeDeviceWithMik(...a),
  };
});
const mockRotate = jest.fn();
jest.mock("@/lib/identity/identity-rotation-flow", () => ({
  rotateIdentityKeyWithServices: (...a: unknown[]) => mockRotate(...a),
}));
const { DeviceLinkError } = jest.requireMock("@/lib/identity/device-linking") as { DeviceLinkError: new (c: string, m: string) => Error };

const expoRouter = jest.requireMock("expo-router") as {
  useRouter: () => { replace: jest.Mock; push: jest.Mock; back: jest.Mock };
  useLocalSearchParams: jest.Mock;
};

/** Plain-language UI (B): key replacement opens from Settings → Advanced via ?advancedAction=. */
function openFromAdvanced(action: "rotate-usk" | "rotate-key") {
  expoRouter.useLocalSearchParams.mockReturnValue({ advancedAction: action });
}
async function reopenFromAdvanced(
  view: { unmount: () => Promise<void> | void },
  action: "rotate-usk" | "rotate-key",
  services: Parameters<typeof renderWithServices>[1],
) {
  await view.unmount();
  openFromAdvanced(action);
  return renderWithServices(<DevicesScreen />, services);
}
const H48 = 48 * 3600_000;
let alertSpy: jest.SpyInstance;

/** Press the named button of the last Alert.alert call. */
async function pressAlertButton(text: string) {
  const buttons = alertSpy.mock.calls.at(-1)?.[2] as { text: string; onPress?: () => void }[] | undefined;
  const b = buttons?.find((x) => x.text === text);
  if (!b?.onPress) throw new Error(`no alert button ${text}`);
  await act(() => b.onPress!());
}

function started() {
  return {
    linkId: randomId("link"),
    expiresAt: Date.now() + 5 * 60_000,
    qr: `gdot-link:v1:${randomId("qr")}`,
    safetyCode: "1234 5678",
    deviceName: "Test Phone 9",
  };
}

beforeEach(() => {
  for (const f of [...Object.values(mockFlows), ...Object.values(mockLinking), mockRotate]) f.mockReset();
  mockFlows.approverDepsFromServices.mockResolvedValue({ deps: "approver" });
  mockRefreshAuth.mockClear();
  alertSpy = jest.spyOn(Alert, "alert").mockImplementation(() => undefined);
});
afterEach(() => alertSpy.mockRestore());
afterEach(() => expoRouter.useLocalSearchParams.mockReturnValue({}));

describe("Link this phone (new phone)", () => {
  async function toQr(services = mockAppServices()) {
    const s = started();
    mockFlows.startLinkWithServices.mockResolvedValue(s);
    const user = userEvent.setup();
    await renderWithServices(<LinkDeviceScreen />, services);
    const pin = `pin-${randomId().slice(0, 6)}`;
    await user.type(screen.getByPlaceholderText(/PIN or password \(min/), pin);
    await user.type(screen.getByPlaceholderText("Confirm PIN or password"), pin);
    await user.press(screen.getByText("Show link code"));
    return { s, pin, user, services };
  }

  it("requires a matching PIN before anything is created", async () => {
    const user = userEvent.setup();
    await renderWithServices(<LinkDeviceScreen />);
    await user.type(screen.getByPlaceholderText(/PIN or password \(min/), "abcd1234");
    await user.type(screen.getByPlaceholderText("Confirm PIN or password"), "abcd9999");
    await user.press(screen.getByText("Show link code"));
    expect(alertSpy).toHaveBeenCalledWith("PIN or password mismatch", expect.any(String));
    expect(mockFlows.startLinkWithServices).not.toHaveBeenCalled();
  });

  it("shows the QR + check code with the phone model as name, then a pending approval leads to the 48 h notice and Chats", async () => {
    mockFlows.pollLinkWithServices.mockResolvedValueOnce({ status: "waiting" }).mockResolvedValue({ status: "approved", userId: "u", sealed: new Uint8Array(1) });
    const activatesAt = Date.now() + H48;
    mockFlows.completeLinkWithServices.mockResolvedValue({ state: "PENDING", activatesAt, pendingWindowHours: 48, contacts: [] });
    const { pin, s, user, services } = await toQr();
    expect(await screen.findByTestId("link-qr")).toBeTruthy();
    expect(screen.getByTestId("link-safety-code").props.children).toBe(s.safetyCode);
    expect(mockFlows.startLinkWithServices).toHaveBeenCalledWith(services, expect.objectContaining({ appPin: pin, deviceName: "Test Phone 9", enableBiometric: false }));
    await act(async () => {
      jest.advanceTimersByTime(2100);
    });
    expect(await screen.findByTestId("link-pending-notice")).toBeTruthy();
    expect(mockFlows.completeLinkWithServices).toHaveBeenCalledTimes(1);
    await user.press(screen.getByText("Continue"));
    await waitFor(() => expect(expoRouter.useRouter().replace).toHaveBeenCalledWith("/(tabs)/chats"));
    expect(mockRefreshAuth).toHaveBeenCalled();
  });

  it("the pending notice tells the real waiting time of the account (72 hours)", async () => {
    mockFlows.pollLinkWithServices.mockResolvedValue({ status: "approved", userId: "u", sealed: new Uint8Array(1) });
    mockFlows.completeLinkWithServices.mockResolvedValue({ state: "PENDING", activatesAt: Date.now() + 72 * 3600_000, pendingWindowHours: 72, contacts: [] });
    await toQr();
    await act(async () => {
      jest.advanceTimersByTime(2100);
    });
    const notice = await screen.findByTestId("link-pending-notice");
    expect(notice.props.children).toMatch(/\(after 72 hours\)/);
    expect(notice.props.children).not.toMatch(/48/);
  });

  it("the pending notice shows the signed 72 h wait even when this phone's clock is hours off (P2-17)", async () => {
    mockFlows.pollLinkWithServices.mockResolvedValue({ status: "approved", userId: "u", sealed: new Uint8Array(1) });
    // Local clock 13 h ahead of the approver: a Date.now() countdown would say 59 hours.
    mockFlows.completeLinkWithServices.mockResolvedValue({ state: "PENDING", activatesAt: Date.now() + 59 * 3600_000, pendingWindowHours: 72, contacts: [] });
    await toQr();
    await act(async () => {
      jest.advanceTimersByTime(2100);
    });
    const notice = await screen.findByTestId("link-pending-notice");
    expect(notice.props.children).toMatch(/\(after 72 hours\)/);
    expect(notice.props.children).not.toMatch(/59/);
  });

  it("fallback without a signed window says '1 hour', never '1 hours'", async () => {
    mockFlows.pollLinkWithServices.mockResolvedValue({ status: "approved", userId: "u", sealed: new Uint8Array(1) });
    mockFlows.completeLinkWithServices.mockResolvedValue({ state: "PENDING", activatesAt: Date.now() + 10 * 60_000, pendingWindowHours: null, contacts: [] });
    await toQr();
    await act(async () => {
      jest.advanceTimersByTime(2100);
    });
    const notice = await screen.findByTestId("link-pending-notice");
    expect(notice.props.children).toMatch(/\(after 1 hour\)/);
    expect(notice.props.children).not.toMatch(/1 hours/);
  });

  it("instant approval: active right away", async () => {
    mockFlows.pollLinkWithServices.mockResolvedValue({ status: "approved", userId: "u", sealed: new Uint8Array(1) });
    mockFlows.completeLinkWithServices.mockResolvedValue({ state: "ACTIVE", activatesAt: null, pendingWindowHours: null, contacts: [] });
    await toQr();
    expect(await screen.findByText(/This phone is active/)).toBeTruthy();
  });

  it("an expired code offers a new one", async () => {
    mockFlows.pollLinkWithServices.mockRejectedValue(new DeviceLinkError("EXPIRED", "expired"));
    const { user } = await toQr();
    expect(await screen.findByText("Code expired")).toBeTruthy();
    const second = started();
    mockFlows.startLinkWithServices.mockResolvedValue(second);
    mockFlows.pollLinkWithServices.mockReset().mockResolvedValue({ status: "waiting" });
    await user.press(screen.getByText("New code"));
    await waitFor(() => expect(mockFlows.startLinkWithServices).toHaveBeenCalledTimes(2));
    expect(await screen.findByTestId("link-qr")).toBeTruthy();
  });

  it("never shows the inline fingerprint switch, even when strong biometrics are available", async () => {
    const services = mockAppServices();
    (services.kekManager.canUseBiometric as jest.Mock).mockResolvedValue(true);
    const s = started();
    mockFlows.startLinkWithServices.mockResolvedValue(s);
    mockFlows.pollLinkWithServices.mockResolvedValue({ status: "waiting" });
    const user = userEvent.setup();
    await renderWithServices(<LinkDeviceScreen />, services);
    await screen.findByText("Show link code");
    expect(screen.queryByTestId("link-enable-biometric-switch")).toBeNull();
    await user.type(screen.getByPlaceholderText(/PIN or password \(min/), "abcd1234");
    await user.type(screen.getByPlaceholderText("Confirm PIN or password"), "abcd1234");
    await user.press(screen.getByText("Show link code"));
    await waitFor(() => expect(mockFlows.startLinkWithServices).toHaveBeenCalledWith(services, expect.objectContaining({ appPin: "abcd1234", enableBiometric: false })));
  });
});

describe("Link a new device (existing phone)", () => {
  function scanned(name = "Pixel 9") {
    return { qr: { linkId: randomId("l"), name }, safetyCode: "8765 4321", keys: {}, session: {} };
  }
  async function paste(services = mockAppServices()) {
    const sc = scanned();
    mockLinking.inspectLink.mockResolvedValue(sc);
    const user = userEvent.setup();
    await renderWithServices(<LinkApproveScreen />, services);
    await user.type(screen.getByTestId("link-manual-input"), "gdot-link:v1:abc");
    await user.press(screen.getByText("Continue"));
    expect(await screen.findByTestId("approve-safety-code")).toBeTruthy();
    return { sc, user, services };
  }

  it("shows the check code; default 48 h add calls the pending approval and goes back", async () => {
    mockLinking.approveLinkPending.mockResolvedValue({ activatesAt: Date.now() + H48 });
    const { sc, user, services } = await paste();
    expect(mockLinking.inspectLink).toHaveBeenCalledWith(services.linkSessionsApi, "gdot-link:v1:abc");
    expect(screen.getByTestId("approve-safety-code").props.children).toBe(sc.safetyCode);
    expect(screen.getByText(/Add “Pixel 9”/)).toBeTruthy();
    expect(screen.getByTestId("link-mode-pending").props.accessibilityState).toEqual({ selected: true });
    await user.press(screen.getByTestId("link-approve-button"));
    await waitFor(() => expect(mockLinking.approveLinkPending).toHaveBeenCalledWith({ deps: "approver" }, sc));
    expect(expoRouter.useRouter().back).toHaveBeenCalled();
    expect(alertSpy).toHaveBeenCalledWith("Device added", expect.stringMatching(/becomes active/));
  });

  it("recovery code mode validates the 24 words before calling the instant add", async () => {
    mockLinking.approveLinkWithMik.mockResolvedValue({});
    const { sc, user } = await paste();
    await user.press(screen.getByTestId("link-mode-mik"));
    await user.type(screen.getByTestId("link-recovery-words"), "not a real code");
    await user.press(screen.getByTestId("link-approve-button"));
    expect(alertSpy).toHaveBeenCalledWith("Recovery code", expect.any(String));
    expect(mockLinking.approveLinkWithMik).not.toHaveBeenCalled();
    const entropy = generateRecoveryEntropy();
    await fireEvent.changeText(screen.getByTestId("link-recovery-words"), entropyToWords(entropy).join(" "));
    await user.press(screen.getByTestId("link-approve-button"));
    await waitFor(() => expect(mockLinking.approveLinkWithMik).toHaveBeenCalledWith({ deps: "approver" }, sc, expect.objectContaining({ passphrase: "" })));
    const passed = mockLinking.approveLinkWithMik.mock.calls[0][2].entropy as Uint8Array;
    expect(passed.every((b) => b === 0)).toBe(true); // wiped after use
  });

  it("second-device mode starts a co-sign request", async () => {
    mockLinking.startCosign.mockResolvedValue({});
    const { sc, user } = await paste();
    await user.press(screen.getByTestId("link-mode-cosign"));
    await user.press(screen.getByTestId("link-approve-button"));
    await waitFor(() => expect(mockLinking.startCosign).toHaveBeenCalledWith({ deps: "approver" }, sc));
    expect(alertSpy).toHaveBeenCalledWith("Waiting for your other device", expect.any(String));
  });

  it("a code whose keys do not match is refused", async () => {
    mockLinking.inspectLink.mockRejectedValue(new DeviceLinkError("FINGERPRINT_MISMATCH", "Do not link."));
    const user = userEvent.setup();
    await renderWithServices(<LinkApproveScreen />);
    await user.type(screen.getByTestId("link-manual-input"), "gdot-link:v1:x");
    await user.press(screen.getByText("Continue"));
    await waitFor(() => expect(alertSpy).toHaveBeenCalledWith("Can't link", "Do not link."));
    expect(screen.queryByTestId("approve-safety-code")).toBeNull();
  });
});

describe("Your devices", () => {
  const dev = (o: Partial<{ deviceId: string; name: string | null; state: "ACTIVE" | "PENDING"; activatesAt: number | null; isThisDevice: boolean; appVersion: string | null }>) => ({
    deviceId: randomId("dev"),
    name: "Phone",
    hwLevel: "STRONGBOX" as const,
    state: "ACTIVE" as const,
    activatesAt: null,
    isThisDevice: false,
    ...o,
  });

  function servicesWith(state: Parameters<typeof mockDeviceLinkService>[0]) {
    const deviceLinkService = mockDeviceLinkService(state);
    return { services: mockAppServices({ deviceLinkService } as never), deviceLinkService };
  }

  describe("app versions (P2-07)", () => {
    it("shows each device's version and flags an older active device", async () => {
      const me = dev({ isThisDevice: true, name: "My phone", appVersion: CLIENT_VERSION });
      const old = dev({ name: "Old tablet", appVersion: "0.3.9" });
      const current = dev({ name: "Laptop", appVersion: CLIENT_VERSION });
      const { services } = servicesWith({ thisDevice: me, devices: [me, old, current] });
      await renderWithServices(<DevicesScreen />, services);
      expect(screen.getByTestId(`device-version-${old.deviceId}`)).toHaveTextContent("v0.3.9");
      expect(screen.getByTestId(`device-version-${me.deviceId}`)).toHaveTextContent(`v${CLIENT_VERSION}`);
      expect(screen.getByTestId(`device-outdated-${old.deviceId}`)).toHaveTextContent("Update needed");
      expect(screen.queryByTestId(`device-outdated-${current.deviceId}`)).toBeNull();
      expect(screen.queryByTestId(`device-outdated-${me.deviceId}`)).toBeNull();
      expect(screen.getByTestId("devices-outdated-notice")).toHaveTextContent(/A device needs an update/);
      expect(screen.getByTestId("devices-outdated-notice")).toHaveTextContent(/Keep all your devices on the latest app/);
    });

    it("counts several outdated devices", async () => {
      const me = dev({ isThisDevice: true, appVersion: CLIENT_VERSION });
      const a = dev({ appVersion: "0.1.0" });
      const b = dev({ appVersion: "0.3.0-beta.2" });
      const { services } = servicesWith({ thisDevice: me, devices: [me, a, b] });
      await renderWithServices(<DevicesScreen />, services);
      expect(screen.getByTestId("devices-outdated-notice")).toHaveTextContent(/2 devices need an update/);
    });

    it("hides the warning when every device is current, unknown, newer or still pending", async () => {
      const me = dev({ isThisDevice: true, appVersion: "0.0.1" });
      const unknown = dev({ appVersion: null });
      const newer = dev({ appVersion: "99.0.0" });
      const junk = dev({ appVersion: "garbage" });
      const pending = dev({ state: "PENDING", activatesAt: Date.now() + 3600_000, appVersion: "0.1.0" });
      const { services } = servicesWith({ thisDevice: me, devices: [me, unknown, newer, junk, pending] });
      await renderWithServices(<DevicesScreen />, services);
      expect(screen.queryByTestId("devices-outdated-notice")).toBeNull();
      expect(screen.queryByText("Update needed")).toBeNull();
      expect(screen.queryByTestId(`device-version-${unknown.deviceId}`)).toBeNull();
      expect(screen.getByTestId(`device-version-${newer.deviceId}`)).toHaveTextContent("v99.0.0");
    });
  });

  it("lists devices with state and countdown; vetoes a pending device after confirmation", async () => {
    const me = dev({ isThisDevice: true, name: "My phone" });
    const tab = dev({ name: "Tablet", state: "PENDING", activatesAt: Date.now() + 5 * 3600_000 });
    const { services, deviceLinkService } = servicesWith({ thisDevice: me, devices: [me, tab], pendingOthers: [tab] });
    mockLinking.vetoDevice.mockResolvedValue({});
    const user = userEvent.setup();
    await renderWithServices(<DevicesScreen />, services);
    expect(screen.getByText("My phone · this phone")).toBeTruthy();
    expect(screen.getByText(/Waiting · active in 5 h/)).toBeTruthy();
    expect(deviceLinkService.refresh).toHaveBeenCalled();
    await user.press(screen.getByTestId(`veto-${tab.deviceId}`));
    await pressAlertButton("Cancel device");
    await waitFor(() => expect(mockLinking.vetoDevice).toHaveBeenCalledWith({ deps: "approver", submit: services.accountsApi }, tab.deviceId));
  });

  it("removing another device needs the recovery code", async () => {
    const me = dev({ isThisDevice: true });
    const other = dev({ name: "Old phone" });
    const { services } = servicesWith({ thisDevice: me, devices: [me, other] });
    mockFlows.revokeDeviceFromServices.mockClear();
    const user = userEvent.setup();
    await renderWithServices(<DevicesScreen />, services);
    expect(screen.queryByTestId(`remove-${me.deviceId}`)).toBeNull();
    await user.press(screen.getByTestId(`remove-${other.deviceId}`));
    // Round 8: the dialog says the account's signing key is replaced too.
    expect(screen.getByText(/gets a new security key/)).toBeTruthy();
    await user.type(screen.getByTestId("remove-recovery-words"), "wrong words");
    await user.press(screen.getByTestId("remove-confirm"));
    expect(alertSpy).toHaveBeenCalledWith("Recovery code", expect.any(String));
    const words = entropyToWords(generateRecoveryEntropy()).join(" ");
    await fireEvent.changeText(screen.getByTestId("remove-recovery-words"), words);
    await user.press(screen.getByTestId("remove-confirm"));
    // The app flow (link-flows revokeDeviceFromServices) rotates the USK and pushes it to our devices.
    await waitFor(() =>
      expect(mockFlows.revokeDeviceFromServices).toHaveBeenCalledWith(services, other.deviceId, expect.objectContaining({ passphrase: "" })),
    );
    expect(mockLinking.revokeDeviceWithMik).not.toHaveBeenCalled();
  });

  it("a failed recovery-code removal shows the reason and keeps the dialog open", async () => {
    const me = dev({ isThisDevice: true });
    const other = dev({ name: "Old laptop" });
    const { services } = servicesWith({ thisDevice: me, devices: [me, other] });
    mockFlows.revokeDeviceFromServices.mockRejectedValueOnce(new Error("Network down"));
    const user = userEvent.setup();
    await renderWithServices(<DevicesScreen />, services);
    await user.press(screen.getByTestId(`remove-${other.deviceId}`));
    await fireEvent.changeText(screen.getByTestId("remove-recovery-words"), entropyToWords(generateRecoveryEntropy()).join(" "));
    await user.press(screen.getByTestId("remove-confirm"));
    await waitFor(() => expect(alertSpy).toHaveBeenCalledWith("Could not remove", expect.stringMatching(/Network down/)));
    expect(screen.getByTestId("remove-confirm")).toBeTruthy();
  });

  it("USK replaced while this phone was away: names hidden until synced, shown once it has the new key", async () => {
    const me = dev({ isThisDevice: true, name: null });
    const other = dev({ name: null });
    const { services, deviceLinkService } = servicesWith({ thisDevice: me, devices: [me, other], hasUsk: false, uskStale: true });
    await renderWithServices(<DevicesScreen />, services);
    expect(screen.getAllByText(/Device \(name appears after syncing\)/)).toHaveLength(2);
    expect(screen.queryByText(/hidden until active/)).toBeNull();
    const named = [{ ...me, name: "My phone" }, { ...other, name: "Laptop" }];
    await act(() => deviceLinkService.store.setState({ devices: named, thisDevice: named[0]!, hasUsk: true, uskStale: false }));
    expect(screen.getByText("My phone · this phone")).toBeTruthy();
    expect(screen.getByText("Laptop")).toBeTruthy();
    expect(screen.queryByText(/hidden until synced/)).toBeNull();
  });

  it("rotating this phone's key needs the recovery code and tells the user what contacts see", async () => {
    const me = dev({ isThisDevice: true });
    const other = dev({ name: "Tablet" });
    const { services } = servicesWith({ thisDevice: me, devices: [me, other] });
    mockRotate.mockResolvedValue({ version: 3, sessions: 1, senderKeys: 0 });
    const user = userEvent.setup();
    openFromAdvanced("rotate-key");
    await renderWithServices(<DevicesScreen />, services);
    expect(await screen.findByTestId("rotate-confirm")).toBeTruthy();
    expect(screen.getByText("Replace this phone's security key?")).toBeTruthy();
    await user.type(screen.getByTestId("remove-recovery-words"), "not words");
    await user.press(screen.getByTestId("rotate-confirm"));
    expect(alertSpy).toHaveBeenCalledWith("Recovery code", expect.any(String));
    expect(mockRotate).not.toHaveBeenCalled();
    await fireEvent.changeText(screen.getByTestId("remove-recovery-words"), entropyToWords(generateRecoveryEntropy()).join(" "));
    await user.press(screen.getByTestId("rotate-confirm"));
    await waitFor(() => expect(mockRotate).toHaveBeenCalledWith(services, expect.objectContaining({ passphrase: "" })));
    await waitFor(() => expect(alertSpy).toHaveBeenCalledWith("Security key replaced", expect.stringMatching(/accept your new safety number/)));
    // The entropy handed over is wiped after use.
    const passed = mockRotate.mock.calls[0]![1] as { entropy: Uint8Array };
    expect(passed.entropy.every((b) => b === 0)).toBe(true);
  });

  it("a failed rotation shows the reason and keeps the dialog open", async () => {
    const me = dev({ isThisDevice: true });
    const { services } = servicesWith({ thisDevice: me, devices: [me] });
    mockRotate.mockRejectedValue(new Error("This recovery code does not belong to this account."));
    const user = userEvent.setup();
    openFromAdvanced("rotate-key");
    await renderWithServices(<DevicesScreen />, services);
    await screen.findByTestId("rotate-confirm");
    await fireEvent.changeText(screen.getByTestId("remove-recovery-words"), entropyToWords(generateRecoveryEntropy()).join(" "));
    await user.press(screen.getByTestId("rotate-confirm"));
    await waitFor(() => expect(alertSpy).toHaveBeenCalledWith("Could not replace the security key", "This recovery code does not belong to this account."));
    expect(screen.getByTestId("rotate-confirm")).toBeTruthy();
  });

  it("standalone USK rotation validates words, calls rotateUskFromServices, wipes entropy, and clears inputs (P2-06)", async () => {
    const me = dev({ isThisDevice: true });
    const other = dev({ name: "Tablet" });
    const { services } = servicesWith({ thisDevice: me, devices: [me, other] });
    mockFlows.rotateUskFromServices.mockResolvedValue({});
    const user = userEvent.setup();
    openFromAdvanced("rotate-usk");
    const view = await renderWithServices(<DevicesScreen />, services);
    expect(await screen.findByText("Replace account key?")).toBeTruthy();
    expect(screen.getByText(/24-word recovery code itself does not change/)).toBeTruthy();
    await user.type(screen.getByTestId("remove-recovery-words"), "bad words");
    await user.press(screen.getByTestId("rotate-usk-confirm"));
    expect(alertSpy).toHaveBeenCalledWith("Recovery code", expect.any(String));
    expect(mockFlows.rotateUskFromServices).not.toHaveBeenCalled();

    const words = entropyToWords(generateRecoveryEntropy()).join(" ");
    await fireEvent.changeText(screen.getByTestId("remove-recovery-words"), words);
    await fireEvent.changeText(screen.getByTestId("remove-recovery-passphrase"), "my-pass");
    await user.press(screen.getByTestId("rotate-usk-confirm"));
    await waitFor(() => expect(mockFlows.rotateUskFromServices).toHaveBeenCalledWith(services, expect.objectContaining({ passphrase: "my-pass" })));
    await waitFor(() => expect(alertSpy).toHaveBeenCalledWith("Account key replaced", expect.stringMatching(/recovery code did not change/)));
    const passed = mockFlows.rotateUskFromServices.mock.calls[0]![1] as { entropy: Uint8Array };
    expect(passed.entropy.every((b) => b === 0)).toBe(true);

    // Reopening the modal confirms inputs were cleared on submit.
    await reopenFromAdvanced(view, "rotate-usk", services);
    await screen.findByTestId("rotate-usk-confirm");
    expect(screen.getByTestId("remove-recovery-words").props.value).toBe("");
    expect(screen.getByTestId("remove-recovery-passphrase").props.value).toBe("");
  });

  it("a failed standalone USK rotation shows an error, keeps the dialog open, and Cancel clears inputs (P2-06)", async () => {
    const me = dev({ isThisDevice: true });
    const { services } = servicesWith({ thisDevice: me, devices: [me] });
    mockFlows.rotateUskFromServices.mockRejectedValueOnce(new Error("Wrong recovery code."));
    const user = userEvent.setup();
    openFromAdvanced("rotate-usk");
    const view = await renderWithServices(<DevicesScreen />, services);
    await screen.findByTestId("rotate-usk-confirm");
    await fireEvent.changeText(screen.getByTestId("remove-recovery-words"), entropyToWords(generateRecoveryEntropy()).join(" "));
    await fireEvent.changeText(screen.getByTestId("remove-recovery-passphrase"), "secret");
    await user.press(screen.getByTestId("rotate-usk-confirm"));
    await waitFor(() => expect(alertSpy).toHaveBeenCalledWith("Could not replace account key", "Wrong recovery code."));
    expect(screen.getByTestId("rotate-usk-confirm")).toBeTruthy();

    await user.press(screen.getByText("Cancel"));
    await reopenFromAdvanced(view, "rotate-usk", services);
    await screen.findByTestId("rotate-usk-confirm");
    expect(screen.getByTestId("remove-recovery-words").props.value).toBe("");
    expect(screen.getByTestId("remove-recovery-passphrase").props.value).toBe("");
  });

  it("reviews a co-sign request: checked first, then approved", async () => {
    const me = dev({ isThisDevice: true });
    const req = { linkId: randomId("l"), firstDeviceId: randomId("d"), draftBodyBase64: "", firstSignatureBase64: "", newDevice: {} };
    const { services } = servicesWith({ thisDevice: me, devices: [me], cosignRequests: [req as never] });
    mockLinking.checkCosignRequest.mockResolvedValue({ checked: true });
    mockLinking.cosignLink.mockResolvedValue({});
    const user = userEvent.setup();
    await renderWithServices(<DevicesScreen />, services);
    await user.press(screen.getByText("Review"));
    await waitFor(() => expect(mockLinking.checkCosignRequest).toHaveBeenCalledWith({ deps: "approver" }, req));
    await pressAlertButton("Approve");
    await waitFor(() => expect(mockLinking.cosignLink).toHaveBeenCalledWith({ deps: "approver" }, { checked: true }));
  });

  it("a tampered co-sign request is refused with the reason", async () => {
    const me = dev({ isThisDevice: true });
    const { services } = servicesWith({ thisDevice: me, devices: [me], cosignRequests: [{ linkId: "x" } as never] });
    mockLinking.checkCosignRequest.mockRejectedValue(new Error("The request changes other devices."));
    const user = userEvent.setup();
    await renderWithServices(<DevicesScreen />, services);
    await user.press(screen.getByText("Review"));
    await waitFor(() => expect(alertSpy).toHaveBeenCalledWith("Don't approve", "The request changes other devices."));
    expect(mockLinking.cosignLink).not.toHaveBeenCalled();
  });

  it("this phone pending: notice shown, no veto/link buttons", async () => {
    const me = dev({ isThisDevice: true, state: "PENDING", activatesAt: Date.now() + H48 });
    const other = dev({ state: "PENDING", activatesAt: Date.now() + H48 });
    const { services } = servicesWith({ thisDevice: me, devices: [me, other], pendingOthers: [other] });
    await renderWithServices(<DevicesScreen />, services);
    expect(screen.getByTestId("devices-this-pending")).toBeTruthy();
    expect(screen.queryByTestId(`veto-${other.deviceId}`)).toBeNull();
    expect(screen.queryByTestId("devices-link-new")).toBeNull();
    expect(screen.queryByTestId("rotate-confirm")).toBeNull();
  });
});

describe("Device approval rules in Devices and Link (round 9)", () => {
  const dev = (o: Partial<{ deviceId: string; name: string | null; state: "ACTIVE" | "PENDING"; activatesAt: number | null; isThisDevice: boolean }>) => ({
    deviceId: randomId("dev"),
    name: "Phone",
    hwLevel: "STRONGBOX" as const,
    state: "ACTIVE" as const,
    activatesAt: null,
    isThisDevice: false,
    ...o,
  });
  const STRICT = { pendingWindowHours: 72, addMode: "cosign" as const, removeByDevices: "cosign" as const };

  it("the rules moved off Devices; Settings → Advanced opens the rules screen", async () => {
    const me = dev({ isThisDevice: true });
    const services = mockAppServices({ deviceLinkService: mockDeviceLinkService({ thisDevice: me, devices: [me], policy: STRICT }) } as never);
    const user = userEvent.setup();
    await renderWithServices(<DevicesScreen />, services);
    expect(await screen.findByTestId("devices-link-new")).toBeTruthy();
    expect(screen.queryByTestId("devices-policy")).toBeNull();
    await renderWithServices(<AdvancedSection items={{}} onToggle={() => undefined} />, services);
    expect(screen.queryByTestId("settings-advanced-device-rules")).toBeNull();
    await user.press(screen.getByTestId("settings-advanced-toggle"));
    await user.press(screen.getByTestId("settings-advanced-device-rules"));
    expect(expoRouter.useRouter().push).toHaveBeenCalledWith("/device-policy");
  });

  it("Devices no longer shows the rules summary", async () => {
    const me = dev({ isThisDevice: true });
    await renderWithServices(<DevicesScreen />, mockAppServices({ deviceLinkService: mockDeviceLinkService({ thisDevice: me, devices: [me] }) } as never));
    expect(await screen.findByTestId("devices-link-new")).toBeTruthy();
    expect(screen.queryByText(/Rules for adding and removing devices/)).toBeNull();
    expect(screen.queryByText(/48 h wait/)).toBeNull();
  });

  it("removing an active device offers 'remove with another device' only when the rules allow it", async () => {
    const me = dev({ isThisDevice: true });
    const other = dev({ name: "Tablet" });
    const removal = mockRemovalCosignService();
    const user = userEvent.setup();
    const third = dev({ name: "Laptop" });
    const on = mockAppServices({ deviceLinkService: mockDeviceLinkService({ thisDevice: me, devices: [me, other, third], policy: { ...STRICT, addMode: "pending" } }), removalCosignService: removal } as never);
    await renderWithServices(<DevicesScreen />, on);
    await user.press(screen.getByTestId(`remove-${other.deviceId}`));
    await user.press(screen.getByTestId("remove-with-devices"));
    await waitFor(() => expect(removal.request).toHaveBeenCalledWith(other.deviceId));
    expect(alertSpy).toHaveBeenCalledWith("Waiting for another device", expect.stringMatching(/asked 1 other device/));
    expect(screen.queryByTestId("remove-confirm")).toBeNull(); // dialog closed
  });

  it("no 'remove with another device' when the rules are off or the device is still pending", async () => {
    const me = dev({ isThisDevice: true });
    const other = dev({ name: "Tablet" });
    const waiting = dev({ name: "New", state: "PENDING", activatesAt: Date.now() + H48 });
    const user = userEvent.setup();
    const off = mockAppServices({ deviceLinkService: mockDeviceLinkService({ thisDevice: me, devices: [me, other, waiting] }) } as never);
    await renderWithServices(<DevicesScreen />, off);
    await user.press(screen.getByTestId(`remove-${other.deviceId}`));
    expect(screen.queryByTestId("remove-with-devices")).toBeNull();
  });

  it("a failed request shows the reason and keeps the dialog open", async () => {
    const me = dev({ isThisDevice: true });
    const other = dev({ name: "Tablet" });
    const removal = mockRemovalCosignService();
    removal.request.mockRejectedValueOnce(new Error("You need a third active device to remove this one without the recovery code."));
    const user = userEvent.setup();
    await renderWithServices(<DevicesScreen />, mockAppServices({ deviceLinkService: mockDeviceLinkService({ thisDevice: me, devices: [me, other, dev({ name: "Laptop" })], policy: STRICT }), removalCosignService: removal } as never));
    await user.press(screen.getByTestId(`remove-${other.deviceId}`));
    await user.press(screen.getByTestId("remove-with-devices"));
    await waitFor(() => expect(alertSpy).toHaveBeenCalledWith("Could not ask", expect.stringMatching(/third active device/)));
    expect(screen.getByTestId("remove-confirm")).toBeTruthy();
  });

  describe("two-device removal pre-check (P2-12)", () => {
    it("3 active devices and a non-endorser target: the button and USK note are shown and ask the other device", async () => {
      const me = dev({ isThisDevice: true });
      const target = dev({ name: "Old tablet" });
      const third = dev({ name: "Laptop", endorserDeviceId: me.deviceId } as never);
      const removal = mockRemovalCosignService();
      const user = userEvent.setup();
      await renderWithServices(<DevicesScreen />, mockAppServices({ deviceLinkService: mockDeviceLinkService({ thisDevice: me, devices: [me, target, third], policy: STRICT }), removalCosignService: removal } as never));
      await user.press(screen.getByTestId(`remove-${target.deviceId}`));
      expect(screen.queryByTestId("remove-with-devices-blocked")).toBeNull();
      expect(screen.getByTestId("remove-with-devices-usk-note")).toBeTruthy();
      expect(screen.getByText(/Replacing the account key \(which protects device names\) requires your 24-word recovery code/)).toBeTruthy();
      await user.press(screen.getByTestId("remove-with-devices"));
      await waitFor(() => expect(removal.request).toHaveBeenCalledWith(target.deviceId));
    });

    it("only 2 active devices: no broken button, the recovery-code explanation is shown", async () => {
      const me = dev({ isThisDevice: true });
      const target = dev({ name: "Old tablet" });
      const waiting = dev({ name: "New", state: "PENDING", activatesAt: Date.now() + H48 });
      const removal = mockRemovalCosignService();
      const user = userEvent.setup();
      await renderWithServices(<DevicesScreen />, mockAppServices({ deviceLinkService: mockDeviceLinkService({ thisDevice: me, devices: [me, target, waiting], policy: STRICT }), removalCosignService: removal } as never));
      await user.press(screen.getByTestId(`remove-${target.deviceId}`));
      expect(screen.queryByTestId("remove-with-devices")).toBeNull();
      expect(screen.getByTestId("remove-with-devices-blocked")).toBeTruthy();
      expect(screen.getByText(/needs a third active device to approve/)).toBeTruthy();
      expect(screen.getByText(/24 recovery words above/)).toBeTruthy();
      expect(screen.getByTestId("remove-confirm")).toBeTruthy();
      expect(removal.request).not.toHaveBeenCalled();
    });

    it("target approved another active device: no broken button, the endorser explanation is shown", async () => {
      const me = dev({ isThisDevice: true });
      const target = dev({ name: "Old tablet" });
      const child = dev({ name: "Laptop", endorserDeviceId: target.deviceId } as never);
      const removal = mockRemovalCosignService();
      const user = userEvent.setup();
      await renderWithServices(<DevicesScreen />, mockAppServices({ deviceLinkService: mockDeviceLinkService({ thisDevice: me, devices: [me, target, child], policy: STRICT }), removalCosignService: removal } as never));
      await user.press(screen.getByTestId(`remove-${target.deviceId}`));
      expect(screen.queryByTestId("remove-with-devices")).toBeNull();
      expect(screen.getByText(/approved another device that is still in your list/)).toBeTruthy();
      expect(screen.getByText(/Remove that device first, or use your 24 recovery words/)).toBeTruthy();
      expect(removal.request).not.toHaveBeenCalled();
    });

    it("no note when the rules are off", async () => {
      const me = dev({ isThisDevice: true });
      const target = dev({ name: "Old tablet" });
      const user = userEvent.setup();
      await renderWithServices(<DevicesScreen />, mockAppServices({ deviceLinkService: mockDeviceLinkService({ thisDevice: me, devices: [me, target] }) } as never));
      await user.press(screen.getByTestId(`remove-${target.deviceId}`));
      expect(screen.queryByTestId("remove-with-devices")).toBeNull();
      expect(screen.queryByTestId("remove-with-devices-blocked")).toBeNull();
    });
  });

  describe("device renaming and stale-USK warning (P2-08)", () => {
    it("shows Rename button when hasUsk is true and hides it when hasUsk is false (stale USK)", async () => {
      const me = dev({ isThisDevice: true, name: "My Phone" });
      const other = dev({ name: "Tablet" });

      const { unmount } = await renderWithServices(
        <DevicesScreen />,
        mockAppServices({ deviceLinkService: mockDeviceLinkService({ thisDevice: me, devices: [me, other], hasUsk: true, uskStale: false }) } as never),
      );
      expect(screen.getByTestId(`rename-${me.deviceId}`)).toBeTruthy();
      expect(screen.getByTestId(`rename-${other.deviceId}`)).toBeTruthy();
      await unmount();

      await renderWithServices(
        <DevicesScreen />,
        mockAppServices({ deviceLinkService: mockDeviceLinkService({ thisDevice: me, devices: [me, other], hasUsk: false, uskStale: true }) } as never),
      );
      expect(screen.queryByTestId(`rename-${me.deviceId}`)).toBeNull();
      expect(screen.queryByTestId(`rename-${other.deviceId}`)).toBeNull();
    });

    it("rename modal prefills current name, validates blank input, calls renameDeviceFromServices, and refreshes", async () => {
      const me = dev({ isThisDevice: true, name: "My Phone" });
      const other = dev({ name: "Old Tablet" });
      const dls = mockDeviceLinkService({ thisDevice: me, devices: [me, other], hasUsk: true, uskStale: false });
      const services = mockAppServices({ deviceLinkService: dls } as never);
      const user = userEvent.setup();
      await renderWithServices(<DevicesScreen />, services);

      await user.press(screen.getByTestId(`rename-${other.deviceId}`));
      expect(screen.getByTestId("rename-device-modal")).toBeTruthy();
      const input = screen.getByTestId("rename-device-input");
      expect(input.props.value).toBe("Old Tablet");

      // Blank input shows validation alert and does not submit.
      await fireEvent.changeText(input, "   ");
      await user.press(screen.getByTestId("rename-device-confirm"));
      expect(alertSpy).toHaveBeenCalledWith("Device name", "Enter a device name.");
      expect(mockFlows.renameDeviceFromServices).not.toHaveBeenCalled();

      // Valid trimmed name submits, refreshes device list, and closes modal.
      await fireEvent.changeText(input, "  Work Tablet  ");
      await user.press(screen.getByTestId("rename-device-confirm"));
      await waitFor(() => expect(mockFlows.renameDeviceFromServices).toHaveBeenCalledWith(services, other.deviceId, "Work Tablet"));
      expect(dls.refresh).toHaveBeenCalled();
      expect(screen.queryByTestId("rename-device-modal")).toBeNull();
    });

    it("rename failure shows error alert and keeps modal open", async () => {
      const me = dev({ isThisDevice: true, name: "My Phone" });
      const other = dev({ name: null });
      mockFlows.renameDeviceFromServices.mockRejectedValueOnce(new Error("This phone does not hold your account's current key yet."));
      const services = mockAppServices({ deviceLinkService: mockDeviceLinkService({ thisDevice: me, devices: [me, other], hasUsk: true, uskStale: false }) } as never);
      const user = userEvent.setup();
      await renderWithServices(<DevicesScreen />, services);

      await user.press(screen.getByTestId(`rename-${other.deviceId}`));
      expect(screen.getByTestId("rename-device-input").props.value).toBe("");
      await fireEvent.changeText(screen.getByTestId("rename-device-input"), "Restored Tablet");
      await user.press(screen.getByTestId("rename-device-confirm"));
      await waitFor(() => expect(alertSpy).toHaveBeenCalledWith("Could not rename", "This phone does not hold your account's current key yet."));
      expect(screen.getByTestId("rename-device-modal")).toBeTruthy();
    });

    it("shows stale-usk-names-warning in recovery-code removal and standalone USK rotation when uskStale is true", async () => {
      const me = dev({ isThisDevice: true, name: null });
      const other = dev({ name: null });
      const user = userEvent.setup();
      const staleServices = mockAppServices({ deviceLinkService: mockDeviceLinkService({ thisDevice: me, devices: [me, other], hasUsk: false, uskStale: true }) } as never);
      const first = await renderWithServices(<DevicesScreen />, staleServices);

      // Recovery-code removal modal shows the warning.
      await user.press(screen.getByTestId(`remove-${other.deviceId}`));
      expect(screen.getByTestId("stale-usk-names-warning")).toBeTruthy();
      await user.press(screen.getByText("Cancel"));
      await first.unmount();

      // Standalone USK rotation modal (opened from Settings → Advanced) shows the warning.
      openFromAdvanced("rotate-usk");
      const second = await renderWithServices(<DevicesScreen />, staleServices);
      await screen.findByTestId("rotate-usk-confirm");
      expect(screen.getByTestId("stale-usk-names-warning")).toBeTruthy();
      await second.unmount();

      // Identity-key rotation modal does NOT clear names, so no warning.
      openFromAdvanced("rotate-key");
      const third = await renderWithServices(<DevicesScreen />, staleServices);
      await screen.findByTestId("rotate-confirm");
      expect(screen.queryByTestId("stale-usk-names-warning")).toBeNull();
      await third.unmount();

      // When USK is current (uskStale: false), no warning is shown.
      openFromAdvanced("rotate-usk");
      await renderWithServices(
        <DevicesScreen />,
        mockAppServices({ deviceLinkService: mockDeviceLinkService({ thisDevice: me, devices: [me, other], hasUsk: true, uskStale: false }) } as never),
      );
      await screen.findByTestId("rotate-usk-confirm");
      expect(screen.queryByTestId("stale-usk-names-warning")).toBeNull();
    });
  });

  it("a removal request from another device is reviewed and approved or dismissed", async () => {
    const me = dev({ isThisDevice: true });
    const other = dev({ name: "Old tablet" });
    const incoming = { requestId: randomId("r"), targetDeviceId: other.deviceId, firstDeviceId: randomId("d"), receivedAt: Date.now() };
    const removal = mockRemovalCosignService([incoming]);
    const user = userEvent.setup();
    await renderWithServices(<DevicesScreen />, mockAppServices({ deviceLinkService: mockDeviceLinkService({ thisDevice: me, devices: [me, other], policy: STRICT }), removalCosignService: removal } as never));
    expect(screen.getByTestId("removal-request-0")).toBeTruthy();
    await user.press(screen.getByTestId("removal-review-0"));
    expect(alertSpy).toHaveBeenLastCalledWith("Remove “Old tablet”?", expect.stringMatching(/Only approve if you started this/), expect.any(Array));
    await pressAlertButton("Not now");
    expect(removal.dismiss).toHaveBeenCalledWith(incoming.requestId);
    expect(removal.approve).not.toHaveBeenCalled();
    await user.press(screen.getByTestId("removal-review-0"));
    await pressAlertButton("Approve removal");
    await waitFor(() => expect(removal.approve).toHaveBeenCalledWith(incoming.requestId));
  });

  it("a request that fails on approval shows the reason", async () => {
    const me = dev({ isThisDevice: true });
    const incoming = { requestId: randomId("r"), targetDeviceId: randomId("d"), firstDeviceId: randomId("d"), receivedAt: Date.now() };
    const removal = mockRemovalCosignService([incoming]);
    removal.approve.mockRejectedValueOnce(new Error("This request expired. Ask again from the other device."));
    const user = userEvent.setup();
    await renderWithServices(<DevicesScreen />, mockAppServices({ deviceLinkService: mockDeviceLinkService({ thisDevice: me, devices: [me], policy: STRICT }), removalCosignService: removal } as never));
    await user.press(screen.getByTestId("removal-review-0"));
    await pressAlertButton("Approve removal");
    await waitFor(() => expect(alertSpy).toHaveBeenCalledWith("Could not remove", expect.stringMatching(/expired/)));
  });

  it("Link a new device: under 'two devices to add' there is no waiting-time option and 'second device' is selected", async () => {
    mockLinking.startCosign.mockResolvedValue({});
    const services = mockAppServices({ deviceLinkService: mockDeviceLinkService({ policy: STRICT }) } as never);
    const sc = { qr: { linkId: randomId("l"), name: "Pixel 9" }, safetyCode: "8765 4321", keys: {}, session: {} };
    mockLinking.inspectLink.mockResolvedValue(sc);
    const user = userEvent.setup();
    await renderWithServices(<LinkApproveScreen />, services);
    await user.type(screen.getByTestId("link-manual-input"), "gdot-link:v1:abc");
    await user.press(screen.getByText("Continue"));
    expect(await screen.findByTestId("approve-safety-code")).toBeTruthy();
    expect(screen.queryByTestId("link-mode-pending")).toBeNull();
    expect(screen.getByTestId("link-mode-cosign").props.accessibilityState).toEqual({ selected: true });
    await user.press(screen.getByTestId("link-approve-button"));
    await waitFor(() => expect(mockLinking.startCosign).toHaveBeenCalledWith({ deps: "approver" }, sc));
    expect(mockLinking.approveLinkPending).not.toHaveBeenCalled();
  });

  it("Link a new device: the wait shown is the account's (72 hours)", async () => {
    const services = mockAppServices({ deviceLinkService: mockDeviceLinkService({ policy: { pendingWindowHours: 72, addMode: "pending", removeByDevices: "off" } }) } as never);
    mockLinking.inspectLink.mockResolvedValue({ qr: { linkId: randomId("l"), name: "Pixel 9" }, safetyCode: "1111 2222", keys: {}, session: {} });
    const user = userEvent.setup();
    await renderWithServices(<LinkApproveScreen />, services);
    await user.type(screen.getByTestId("link-manual-input"), "gdot-link:v1:abc");
    await user.press(screen.getByText("Continue"));
    expect(await screen.findByText(/Add with 72-hour wait \(recommended\)/)).toBeTruthy();
    expect(screen.getByTestId("link-mode-pending").props.accessibilityState).toEqual({ selected: true });
  });
});

describe("Chats banner", () => {
  const view = (o: object) => ({ ...EMPTY_DEVICE_LINK_STATE, ...o });
  const d = (o: object) => ({ deviceId: randomId("d"), name: null, hwLevel: "TEE" as const, state: "ACTIVE" as const, activatesAt: null, isThisDevice: false, ...o });

  it("texts for: this phone pending, co-sign waiting, another device pending, nothing", () => {
    expect(devicePendingBannerText(view({ thisDevice: d({ isThisDevice: true, state: "PENDING", activatesAt: Date.now() + H48 }) }))).toMatch(/becomes active/);
    expect(devicePendingBannerText(view({ thisDevice: d({ isThisDevice: true }), cosignRequests: [{}] }))).toMatch(/waiting for your approval/);
    expect(devicePendingBannerText(view({ thisDevice: d({ isThisDevice: true }), pendingOthers: [d({ state: "PENDING" })] }))).toMatch(/Not you\? Tap to cancel it/);
    expect(devicePendingBannerText(view({ thisDevice: d({ isThisDevice: true }), pendingOthers: [d({}), d({})] }))).toMatch(/^2 new devices/);
    expect(devicePendingBannerText(view({ thisDevice: d({ isThisDevice: true }) }))).toBeNull();
  });

  it("tapping opens Devices; hidden when nothing is pending", async () => {
    const me = d({ isThisDevice: true });
    const svc = mockDeviceLinkService({ thisDevice: me, pendingOthers: [d({ state: "PENDING" })] });
    const user = userEvent.setup();
    await renderWithServices(<DevicePendingBanner />, mockAppServices({ deviceLinkService: svc } as never));
    await user.press(screen.getByTestId("device-pending-banner"));
    expect(expoRouter.useRouter().push).toHaveBeenCalledWith("/devices");
    await act(() => svc.store.setState({ pendingOthers: [] }));
    expect(screen.queryByTestId("device-pending-banner")).toBeNull();
  });
});

describe("RemovalCosignBanner (P2-13)", () => {
  it("formats text for 0, 1, and multiple pending removal requests", () => {
    expect(removalCosignBannerText([])).toBeNull();
    const one = [{ requestId: "r1", targetDeviceId: "d3", firstDeviceId: "d1", receivedAt: 1000 }];
    expect(removalCosignBannerText(one)).toMatch(/Another device requested approval/);
    const two = [
      ...one,
      { requestId: "r2", targetDeviceId: "d4", firstDeviceId: "d1", receivedAt: 2000 },
    ];
    expect(removalCosignBannerText(two)).toMatch(/^2 device removal requests/);
  });

  it("hidden when empty or service omitted; shown when incoming has a request and taps to /devices", async () => {
    const removalStore = createStore<{ incoming: { requestId: string; targetDeviceId: string; firstDeviceId: string; receivedAt: number }[] }>(() => ({
      incoming: [],
    }));
    const user = userEvent.setup();

    // Gracefully hidden when removalCosignService is undefined in a partial mock.
    const { unmount } = await renderWithServices(
      <RemovalCosignBanner />,
      mockAppServices({ removalCosignService: undefined } as never),
    );
    expect(screen.queryByTestId("removal-cosign-banner")).toBeNull();
    await unmount();

    await renderWithServices(
      <RemovalCosignBanner />,
      mockAppServices({ removalCosignService: { store: removalStore } } as never),
    );
    expect(screen.queryByTestId("removal-cosign-banner")).toBeNull();

    await act(() =>
      removalStore.setState({
        incoming: [{ requestId: "r1", targetDeviceId: "d3", firstDeviceId: "d1", receivedAt: Date.now() }],
      }),
    );
    await user.press(screen.getByTestId("removal-cosign-banner"));
    expect(expoRouter.useRouter().push).toHaveBeenCalledWith("/devices");

    await act(() => removalStore.setState({ incoming: [] }));
    expect(screen.queryByTestId("removal-cosign-banner")).toBeNull();
  });
});

describe("Settings app-lock card", () => {
  it("PIN always on; fingerprint switch turns the shortcut on and off; rows open Devices / Link", async () => {
    const services = mockAppServices();
    const kek = services.kekManager as unknown as Record<string, jest.Mock>;
    kek.canUseBiometric.mockResolvedValue(true);
    kek.getLockMode.mockResolvedValue("pin");
    const user = userEvent.setup();
    await renderWithServices(<AppLockCard />, services);
    expect((await screen.findByTestId("app-lock-pin-state")).props.children).toBe("On (required)");
    const sw = await screen.findByTestId("app-lock-biometric-switch");
    expect(sw.props.value).toBe(false);
    kek.getLockMode.mockResolvedValue("pin_biometric");
    await fireEvent(sw, "valueChange", true);
    await waitFor(() => expect(kek.enableBiometric).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByTestId("app-lock-biometric-switch").props.value).toBe(true));
    kek.getLockMode.mockResolvedValue("pin");
    await fireEvent(screen.getByTestId("app-lock-biometric-switch"), "valueChange", false);
    await waitFor(() => expect(kek.disableBiometric).toHaveBeenCalledTimes(1));
    await user.press(screen.getByTestId("settings-devices-row"));
    expect(expoRouter.useRouter().push).toHaveBeenCalledWith("/devices");
    await user.press(screen.getByTestId("settings-link-device-row"));
    expect(expoRouter.useRouter().push).toHaveBeenCalledWith("/link-approve");
  });

  it("no fingerprint hardware: no switch; an enable failure is shown", async () => {
    const services = mockAppServices();
    await renderWithServices(<AppLockCard />, services);
    await screen.findByTestId("app-lock-pin-state");
    expect(screen.queryByTestId("app-lock-biometric-switch")).toBeNull();

    const s2 = mockAppServices();
    const kek = s2.kekManager as unknown as Record<string, jest.Mock>;
    kek.canUseBiometric.mockResolvedValue(true);
    kek.enableBiometric.mockRejectedValue(new Error("Fingerprint not enrolled"));
    await renderWithServices(<AppLockCard />, s2);
    const sws = await screen.findAllByTestId("app-lock-biometric-switch");
    await fireEvent(sws.at(-1)!, "valueChange", true);
    await waitFor(() => expect(alertSpy).toHaveBeenCalledWith("Fingerprint", "Fingerprint not enrolled"));
  });
});
