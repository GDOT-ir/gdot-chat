/**
 * Lighter mode setting and the central hook.
 * Each test sets its own settings fixture.
 */
import React from "react";
import { AccessibilityInfo, Text } from "react-native";
import { fireEvent, screen, waitFor } from "@testing-library/react-native";

import SettingsScreen from "@/app/(tabs)/settings";
import { ProfileAvatar } from "@/components/profile-avatar";
import { useLighterMode } from "@/lib/ui/lighter-mode";
import { useSettingsStore } from "@/stores/settings-store";
import { mockAppServices, renderWithServices } from "./helpers";

jest.mock("@/lib/providers/auth-provider", () => ({
  useAuth: () => ({ signOut: jest.fn(async () => ({ failures: [] })) }),
}));

function Probe() {
  const mode = useLighterMode();
  return (
    <Text testID="lighter-probe">
      {JSON.stringify({
        reduceAnimations: mode.reduceAnimations,
        lighterInterface: mode.lighterInterface,
      })}
    </Text>
  );
}

describe("lighter mode setting", () => {
  it("shows Lighter mode in the normal settings list and saves the switch", async () => {
    useSettingsStore.setState((state) => ({
      toggles: { ...state.toggles, "fast-mode": false },
    }));
    await renderWithServices(<SettingsScreen />, mockAppServices());
    const row = screen.getByTestId("settings-row-fast-mode");
    expect(row).toHaveTextContent(/Lighter mode/);
    expect(row).toHaveTextContent(/Fewer animations and effects, for slower phones/);
    expect(screen.queryByText("Fast mode")).toBeNull();

    await fireEvent.press(screen.getByTestId("settings-toggle-fast-mode"));
    expect(useSettingsStore.getState().toggles["fast-mode"]).toBe(true);
  });
});

describe("lighter mode hook", () => {
  it("turns the lighter interface on only when the saved switch is on", async () => {
    jest.spyOn(AccessibilityInfo, "isReduceMotionEnabled").mockResolvedValue(false);
    useSettingsStore.setState((state) => ({
      toggles: { ...state.toggles, "fast-mode": true },
    }));
    await renderWithServices(<Probe />, mockAppServices());
    await waitFor(() =>
      expect(screen.getByTestId("lighter-probe")).toHaveTextContent(
        JSON.stringify({ reduceAnimations: true, lighterInterface: true }),
      ),
    );
  });

  it("reduces animations when the phone asks to remove animations, without the lighter interface", async () => {
    jest.spyOn(AccessibilityInfo, "isReduceMotionEnabled").mockResolvedValue(true);
    useSettingsStore.setState((state) => ({
      toggles: { ...state.toggles, "fast-mode": false },
    }));
    await renderWithServices(<Probe />, mockAppServices());
    await waitFor(() =>
      expect(screen.getByTestId("lighter-probe")).toHaveTextContent(
        JSON.stringify({ reduceAnimations: true, lighterInterface: false }),
      ),
    );
  });

  it("removes the profile photo shadow only when the lighter interface is on", async () => {
    jest.spyOn(AccessibilityInfo, "isReduceMotionEnabled").mockResolvedValue(false);
    useSettingsStore.setState((state) => ({
      toggles: { ...state.toggles, "fast-mode": true },
    }));
    await renderWithServices(<ProfileAvatar initials="FP" />, mockAppServices());
    const avatar = screen.getByText("FP").parent;
    expect(avatar).toBeTruthy();
    const flat = Object.assign({}, ...[avatar!.props.style].flat(Infinity).filter(Boolean));
    expect(flat.shadowOpacity).toBe(0);
    expect(flat.elevation).toBe(0);
  });
});
