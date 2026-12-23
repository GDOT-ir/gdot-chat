import React from "react";
import { fireEvent, render, waitFor } from "@testing-library/react-native";

import { MeshCard } from "@/components/mesh/mesh-card";
import { DEFAULT_MESH_SETTINGS, type MeshSettings } from "@/lib/mesh/mesh-types";

const mockPush = jest.fn();
jest.mock("expo-router", () => ({
  useRouter: () => ({ push: mockPush }),
}));

let currentSettings: MeshSettings = { ...DEFAULT_MESH_SETTINGS };
const listeners = new Set<(snap: unknown) => void>();

const makeSnap = () => ({
  settings: { ...currentSettings },
  active: currentSettings.enabled && currentSettings.mode === "always_on",
  serverReachable: true,
  manualOverrideActive: false,
  peers: [],
  transportStatus: {
    running: currentSettings.enabled && currentSettings.mode === "always_on",
    activeTransports: currentSettings.enabled ? ["lan", "ble"] : [],
    peerCount: 0,
  },
});

const mockMeshService = {
  getSettings: jest.fn(() => ({ ...currentSettings })),
  loadSettings: jest.fn(async () => ({ ...currentSettings })),
  getSnapshot: jest.fn(() => makeSnap()),
  subscribe: jest.fn((cb: (snap: unknown) => void) => {
    listeners.add(cb);
    return () => listeners.delete(cb);
  }),
  updateSettings: jest.fn(async (patch: Partial<MeshSettings>) => {
    currentSettings = { ...currentSettings, ...patch };
    const snap = makeSnap();
    for (const l of listeners) l(snap);
    return { ...currentSettings };
  }),
};

jest.mock("@/lib/services/app-services-context", () => ({
  useAppServices: () => ({ meshRelayService: mockMeshService }),
}));

jest.mock("@/hooks/use-color-scheme", () => ({
  useColorScheme: () => "light",
}));

describe("MeshCard", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    listeners.clear();
    currentSettings = { ...DEFAULT_MESH_SETTINGS };
  });

  it("starts OFF by default and gates enabling behind the radio-visibility warning", async () => {
    const { getByTestId, queryByTestId } = await render(<MeshCard />);
    expect(getByTestId("settings-mesh-status").props.children).toContain("Off");
    expect(queryByTestId("settings-mesh-warning")).toBeNull();

    // Tapping master switch shows warning, does NOT enable immediately
    await fireEvent.press(getByTestId("settings-mesh-master-toggle"));
    expect(getByTestId("settings-mesh-warning")).toBeTruthy();
    expect(mockMeshService.updateSettings).not.toHaveBeenCalled();

    // Cancel keeps it OFF
    await fireEvent.press(getByTestId("settings-mesh-warning-cancel"));
    expect(queryByTestId("settings-mesh-warning")).toBeNull();
    expect(mockMeshService.updateSettings).not.toHaveBeenCalled();

    // Confirm enables Mesh
    await fireEvent.press(getByTestId("settings-mesh-master-toggle"));
    await fireEvent.press(getByTestId("settings-mesh-warning-confirm"));
    await waitFor(() =>
      expect(mockMeshService.updateSettings).toHaveBeenCalledWith({ enabled: true }),
    );
  });

  it("toggles mode, independent transports, relay media cap (including Unlimited), and opens Diagnostics", async () => {
    currentSettings = { ...DEFAULT_MESH_SETTINGS, enabled: true };
    const { getByTestId } = await render(<MeshCard />);

    await fireEvent.press(getByTestId("settings-mesh-mode-always_on"));
    await waitFor(() =>
      expect(getByTestId("settings-mesh-mode-always_on").props.accessibilityState.selected).toBe(true),
    );
    expect(mockMeshService.updateSettings).toHaveBeenCalledWith({ mode: "always_on" });

    await fireEvent.press(getByTestId("settings-mesh-transport-ble"));
    await waitFor(() =>
      expect(getByTestId("settings-mesh-transport-ble").props.accessibilityState.checked).toBe(false),
    );
    expect(mockMeshService.updateSettings).toHaveBeenCalledWith({ enableBle: false });

    await fireEvent.press(getByTestId("settings-mesh-transport-multipeer"));
    await waitFor(() =>
      expect(
        getByTestId("settings-mesh-transport-multipeer").props.accessibilityState.checked,
      ).toBe(false),
    );
    expect(mockMeshService.updateSettings).toHaveBeenCalledWith({ enableMultipeer: false });

    await fireEvent.press(getByTestId("settings-mesh-transport-lan"));
    await waitFor(() =>
      expect(getByTestId("settings-mesh-transport-lan").props.accessibilityState.checked).toBe(false),
    );
    expect(mockMeshService.updateSettings).toHaveBeenCalledWith({ enableLanHotspot: false });

    await fireEvent.press(getByTestId("settings-mesh-cap-unlimited"));
    await waitFor(() =>
      expect(getByTestId("settings-mesh-cap-unlimited").props.accessibilityState.selected).toBe(true),
    );
    expect(mockMeshService.updateSettings).toHaveBeenCalledWith({ relayMediaMaxBytes: 0 });

    await fireEvent.press(getByTestId("settings-mesh-open-diagnostics"));
    expect(mockPush).toHaveBeenCalledWith("/mesh-diagnostics");
  });
});

