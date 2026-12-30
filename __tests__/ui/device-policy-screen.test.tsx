/**
 * Phase 2 round 9 screen: Device approval rules. Making the rules stricter works from this phone;
 * making them looser asks for the 24 recovery words. The signing flows are mocked here (covered by
 * vitest + server E2E); the choices, the recovery-code gate and the hand-offs are real.
 */
import React from "react";
import { Alert } from "react-native";
import { act, fireEvent, screen, userEvent, waitFor } from "@testing-library/react-native";

import DevicePolicyScreen from "@/app/device-policy";
import { identityBannerText } from "@/components/identity/identity-alert-banner";
import type { IdentityAlert } from "@/lib/identity/identity-alerts";
import { entropyToWords, generateRecoveryEntropy } from "@/lib/identity/recovery-code";
import type { PolicyHistoryEntry } from "@/lib/identity/policy-history";
import { DEFAULT_POLICY, type DevicePolicy } from "@/lib/identity/types";
import { mockAppServices, mockDeviceLinkService, randomId, renderWithServices } from "./helpers";

const mockFlows = {
  strengthenPolicyFromServices: jest.fn(async (..._a: unknown[]) => ({})),
  changePolicyFromServices: jest.fn(async (..._a: unknown[]) => ({})),
};
jest.mock("@/lib/auth/link-flows", () => ({
  strengthenPolicyFromServices: (...a: unknown[]) => mockFlows.strengthenPolicyFromServices(...a),
  changePolicyFromServices: (...a: unknown[]) => mockFlows.changePolicyFromServices(...a),
}));

const expoRouter = jest.requireMock("expo-router") as { useRouter: () => { back: jest.Mock } };
let alertSpy: jest.SpyInstance;

beforeEach(() => {
  mockFlows.strengthenPolicyFromServices.mockReset().mockResolvedValue({});
  mockFlows.changePolicyFromServices.mockReset().mockResolvedValue({});
  alertSpy = jest.spyOn(Alert, "alert").mockImplementation(() => undefined);
});
afterEach(() => alertSpy.mockRestore());

const me = (state: "ACTIVE" | "PENDING" = "ACTIVE") => ({
  deviceId: randomId("dev"),
  name: "My phone",
  hwLevel: "STRONGBOX" as const,
  state,
  activatesAt: null,
  isThisDevice: true,
});

async function render(policy: DevicePolicy = DEFAULT_POLICY, thisDevice = me(), policyHistory: PolicyHistoryEntry[] = []) {
  const deviceLinkService = mockDeviceLinkService({ thisDevice, devices: [thisDevice], policy, policyHistory });
  const services = mockAppServices({ deviceLinkService } as never);
  const user = userEvent.setup();
  await renderWithServices(<DevicePolicyScreen />, services);
  return { services, deviceLinkService, user };
}

describe("Device approval rules screen", () => {
  it("shows the current rules and keeps Save off until something changes", async () => {
    await render({ pendingWindowHours: 72, addMode: "cosign", removeByDevices: "off" });
    expect(screen.getByTestId("policy-window-72").props.accessibilityState).toEqual({ selected: true });
    expect(screen.getByTestId("policy-add-cosign").props.value).toBe(true);
    expect(screen.getByTestId("policy-remove-cosign").props.value).toBe(false);
    expect(screen.getByTestId("policy-save").props.accessibilityState?.disabled ?? screen.getByTestId("policy-save").props.disabled).toBeTruthy();
    expect(screen.queryByTestId("policy-needs-recovery")).toBeNull();
  });

  it("stricter rules (longer wait, two devices to add) are saved from this phone, no recovery words", async () => {
    const { services, user } = await render();
    await user.press(screen.getByTestId("policy-window-168"));
    await fireEvent(screen.getByTestId("policy-add-cosign"), "valueChange", true);
    expect(screen.queryByTestId("policy-needs-recovery")).toBeNull();
    await user.press(screen.getByTestId("policy-save"));
    await waitFor(() =>
      expect(mockFlows.strengthenPolicyFromServices).toHaveBeenCalledWith(services, { pendingWindowHours: 168, addMode: "cosign", removeByDevices: "off" }),
    );
    expect(mockFlows.changePolicyFromServices).not.toHaveBeenCalled();
    expect(alertSpy).toHaveBeenCalledWith("Saved", expect.stringMatching(/contacts will be told/));
    expect(expoRouter.useRouter().back).toHaveBeenCalled();
  });

  it.each([
    ["a shorter wait", { ...DEFAULT_POLICY, pendingWindowHours: 72 }, async () => await fireEvent.press(screen.getByTestId("policy-window-24"))],
    ["waiting-time adds again", { ...DEFAULT_POLICY, addMode: "cosign" as const }, async () => await fireEvent(screen.getByTestId("policy-add-cosign"), "valueChange", false)],
    ["removal by two devices", DEFAULT_POLICY, async () => await fireEvent(screen.getByTestId("policy-remove-cosign"), "valueChange", true)],
  ])("%s needs the recovery words: checked before anything is signed", async (_n, start, change) => {
    const { services, user } = await render(start);
    await act(() => change());
    expect(screen.getByTestId("policy-needs-recovery")).toBeTruthy();
    await user.press(screen.getByTestId("policy-save"));
    // No words yet → refused locally.
    expect(alertSpy).toHaveBeenCalledWith("Recovery code", expect.any(String));
    expect(mockFlows.changePolicyFromServices).not.toHaveBeenCalled();
    await fireEvent.changeText(screen.getByTestId("policy-recovery-words"), "not twenty four words");
    await user.press(screen.getByTestId("policy-save"));
    expect(mockFlows.changePolicyFromServices).not.toHaveBeenCalled();
    await fireEvent.changeText(screen.getByTestId("policy-recovery-words"), entropyToWords(generateRecoveryEntropy()).join(" "));
    await fireEvent.changeText(screen.getByTestId("policy-recovery-passphrase"), "pp");
    await user.press(screen.getByTestId("policy-save"));
    await waitFor(() => expect(mockFlows.changePolicyFromServices).toHaveBeenCalledWith(services, expect.any(Object), expect.objectContaining({ passphrase: "pp" })));
    expect(mockFlows.strengthenPolicyFromServices).not.toHaveBeenCalled();
    expect(expoRouter.useRouter().back).toHaveBeenCalled();
  });

  it("a mix of stricter and looser needs the recovery words (looser wins)", async () => {
    await render({ ...DEFAULT_POLICY, addMode: "cosign" });
    await fireEvent.press(screen.getByTestId("policy-window-168"));
    await fireEvent(screen.getByTestId("policy-add-cosign"), "valueChange", false);
    expect(screen.getByTestId("policy-needs-recovery")).toBeTruthy();
  });

  it("a failed save shows the reason and stays on the screen", async () => {
    mockFlows.strengthenPolicyFromServices.mockRejectedValueOnce(new Error("Network down"));
    const { user } = await render();
    await user.press(screen.getByTestId("policy-window-120"));
    await user.press(screen.getByTestId("policy-save"));
    await waitFor(() => expect(alertSpy).toHaveBeenCalledWith("Could not save", "Network down"));
    expect(expoRouter.useRouter().back).not.toHaveBeenCalled();
  });

  it("a phone that is still waiting to become active can only change rules with the recovery code", async () => {
    const { user } = await render(DEFAULT_POLICY, me("PENDING"));
    await user.press(screen.getByTestId("policy-window-168"));
    await user.press(screen.getByTestId("policy-save"));
    expect(mockFlows.strengthenPolicyFromServices).not.toHaveBeenCalled();
  });

  it("follows the account's rules when they change underneath (another device changed them)", async () => {
    const { deviceLinkService } = await render();
    await act(() => deviceLinkService.store.setState({ policy: { pendingWindowHours: 120, addMode: "cosign", removeByDevices: "cosign" } }));
    expect(screen.getByTestId("policy-window-120").props.accessibilityState).toEqual({ selected: true });
    expect(screen.getByTestId("policy-add-cosign").props.value).toBe(true);
    expect(screen.getByTestId("policy-remove-cosign").props.value).toBe(true);
  });

  it("P2-14: shows empty rule-change history state on default rules, and renders Stricter/Looser entries with diffs and signers", async () => {
    const empty = await render();
    expect(screen.getByTestId("policy-history-section")).toBeTruthy();
    expect(screen.getByTestId("policy-history-empty")).toBeTruthy();
    expect(screen.getByText(/No rule changes yet/)).toBeTruthy();
    await act(() => {
      empty.deviceLinkService.store.setState({
        policyHistory: [
        {
          version: 3,
          issuedAt: Date.UTC(2026, 11, 22, 14, 0),
          weakens: true,
          direction: "looser",
          before: { pendingWindowHours: 72, addMode: "cosign", removeByDevices: "off" },
          after: { pendingWindowHours: 72, addMode: "pending", removeByDevices: "cosign" },
          changes: ["New devices: two devices → waiting time", "Two-device removal: off → on"],
          signerKind: "MIK",
          signerDeviceIds: [],
          signerLabel: "Recovery code",
        },
        {
          version: 2,
          issuedAt: Date.UTC(2026, 11, 21, 9, 30),
          weakens: false,
          direction: "stricter",
          before: DEFAULT_POLICY,
          after: { pendingWindowHours: 72, addMode: "cosign", removeByDevices: "off" },
          changes: ["Waiting time: 48 h → 72 h", "New devices: waiting time → two devices"],
          signerKind: "DSK",
          signerDeviceIds: ["dev-1"],
          signerLabel: "My iPhone",
        },
      ],
      });
    });
    expect(screen.queryByTestId("policy-history-empty")).toBeNull();
    expect(screen.getByTestId("policy-history-item-3")).toBeTruthy();
    expect(screen.getByTestId("policy-history-item-2")).toBeTruthy();
    expect(screen.getByText("Looser")).toBeTruthy();
    expect(screen.getByText("Stricter")).toBeTruthy();
    expect(screen.getByText(/Waiting time: 48 h → 72 h/)).toBeTruthy();
    expect(screen.getByText(/Two-device removal: off → on/)).toBeTruthy();
    expect(screen.getByText("Approved with Recovery code")).toBeTruthy();
    expect(screen.getByText("Approved by My iPhone")).toBeTruthy();
  });
});

describe("contact banner for a changed policy", () => {
  const alert = (severity: IdentityAlert["severity"]): IdentityAlert => ({
    id: randomId("a"),
    kind: "contact_policy_changed",
    title: "device approval rules changed",
    key: randomId("k"),
    detail: "",
    createdAt: 1,
    severity,
    userId: "u",
  });

  it("says stricter or easier, never blocks", () => {
    expect(identityBannerText("Bob", [alert("info")], false)).toMatchObject({ body: "Bob made adding or removing their devices stricter.", blocking: false });
    expect(identityBannerText("Bob", [alert("warning")], false)).toMatchObject({ body: "Bob made it easier to add or remove their devices.", blocking: false });
  });
});
