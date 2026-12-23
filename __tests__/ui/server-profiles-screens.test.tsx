/**
 * Phase 3 round 4 — UI tests for ServersScreen and ServerTrustGate (Jest + RNTL).
 */
import React from "react";
import { fireEvent, render, waitFor } from "@testing-library/react-native";

import ServersScreen from "@/app/servers";
import { ServerTrustGate } from "@/components/servers/server-trust-gate";
import { __setActiveProfileForTests } from "@/lib/servers/active-profile";
import { clearTrustBlock, reportTrustBlock } from "@/lib/servers/pin-status";
import type { ServerProfile } from "@/lib/servers/profile-types";
import { setNativePinningForTests } from "@/lib/servers/tls-pinning";

const mockPush = jest.fn();
let mockPathname = "/(tabs)";
jest.mock("expo-router", () => ({
  useRouter: () => ({ push: mockPush, replace: jest.fn(), back: jest.fn() }),
  usePathname: () => mockPathname,
}));
jest.mock("@react-navigation/native", () => ({
  useFocusEffect: (cb: () => void) => {
    const ReactMod = require("react");
    ReactMod.useEffect(() => {
      cb();
    }, [cb]);
  },
}));

const PIN_A = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";
const PIN_B = "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB=";

function makeProfile(overrides: Partial<ServerProfile> = {}): ServerProfile {
  return {
    id: "default",
    displayName: "Main Gdot",
    baseUrl: "https://chat.gdot.example",
    serverId: "11111111-2222-4333-8444-555555555555",
    pins: [{ sha256: PIN_A, label: "Primary", source: "build", addedAt: 1000, removeAfter: null }],
    backupPins: [{ sha256: PIN_B, label: "Backup", source: "build", addedAt: 1000, removeAfter: null }],
    pinMode: "anchor",
    trustMode: "pinned",
    rotationSeq: 0,
    ktPublicKey: null,
    loginOrigin: "gdot-chat",
    minClientVersion: "0.3.0",
    createdAt: 1000,
    lastUsedAt: 1000,
    accountCreated: true,
    ...overrides,
  };
}

const mockProfilesService = {
  list: jest.fn(),
  switchTo: jest.fn(),
  confirmActivePin: jest.fn(),
};

jest.mock("@/lib/services/app-services-context", () => ({
  useAppServices: () => ({
    profiles: mockProfilesService,
  }),
}));

describe("Round 4 UI — ServersScreen and ServerTrustGate", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockPathname = "/(tabs)";
    clearTrustBlock();
    __setActiveProfileForTests(makeProfile());
    setNativePinningForTests(null);
  });

  afterAll(() => {
    __setActiveProfileForTests(null);
    clearTrustBlock();
    setNativePinningForTests(null);
  });

  it("ServersScreen renders multiple profiles, marks active profile, and navigates to Add Server", async () => {
    const p1 = makeProfile({ id: "default", displayName: "Main Gdot", trustMode: "pinned" });
    const p2 = makeProfile({ id: "p_work01", displayName: "Work Intranet", baseUrl: "https://work.local", accountCreated: false });
    mockProfilesService.list.mockResolvedValue({ activeId: "default", profiles: [p1, p2] });

    const { getByTestId, getByText } = await render(<ServersScreen />);
    await waitFor(() => expect(getByTestId("server-row-default")).toBeTruthy());
    expect(getByText("Main Gdot")).toBeTruthy();
    expect(getByText("Work Intranet")).toBeTruthy();
    expect(getByTestId("server-switch-p_work01")).toBeTruthy();

    await fireEvent.press(getByTestId("servers-add"));
    expect(mockPush).toHaveBeenCalledWith("/server-add");
  });

  it("ServerTrustGate shows one-time fingerprint confirmation for unconfirmed existing installs (Decision #6)", async () => {
    const unconfirmed = makeProfile({ trustMode: "unconfirmed", pins: [] });
    __setActiveProfileForTests(unconfirmed);
    setNativePinningForTests({
      setPins: jest.fn(),
      clearPins: jest.fn(),
      pinnedHostCount: () => 1,
      lastFailure: () => null,
      probe: jest.fn().mockResolvedValue(
        JSON.stringify({
          chain: [
            { pin: PIN_B, subject: "CN=chat.gdot.example", issuer: "CN=Gdot CA", isCa: false, notAfter: Date.now() + 86400000 },
            { pin: PIN_A, subject: "CN=Gdot CA", issuer: "CN=Gdot Root", isCa: true, notAfter: Date.now() + 86400000 },
          ],
        }),
      ),
      restartApp: jest.fn(),
      platformStatus: () => "verified",
    });
    mockProfilesService.confirmActivePin.mockResolvedValue(undefined);

    const { getByTestId, getByText } = await render(
      <ServerTrustGate />,
    );

    expect(getByText("Confirm your server")).toBeTruthy();
    await fireEvent.press(getByTestId("trust-gate-probe"));
    await waitFor(() => expect(getByTestId("trust-gate-confirm")).toBeTruthy());
    await fireEvent.press(getByTestId("trust-gate-confirm"));
    await waitFor(() => expect(mockProfilesService.confirmActivePin).toHaveBeenCalledWith(PIN_A, "anchor"));
  });

  it("ServerTrustGate blocks on PIN_MISMATCH and never offers a one-tap accept button (Decision #8)", async () => {
    reportTrustBlock({
      code: "PIN_MISMATCH",
      mismatch: { host: "chat.gdot.example", seenPins: [PIN_B], at: Date.now(), reason: "pin_mismatch" },
    });

    const { getByTestId, queryByText } = await render(
      <ServerTrustGate />,
    );

    expect(getByTestId("trust-gate-PIN_MISMATCH")).toBeTruthy();
    expect(queryByText(/accept/i)).toBeNull();
    expect(queryByText(/trust anyway/i)).toBeNull();
  });
});
