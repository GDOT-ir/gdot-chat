import React from "react";
import { act, render, screen } from "@testing-library/react-native";

const mockSetBackgroundColorAsync = jest.fn((_color: string) => Promise.resolve());
jest.mock("expo-system-ui", () => ({
  setBackgroundColorAsync: (color: string) => mockSetBackgroundColorAsync(color),
}));

import { ThemedText } from "@/components/themed-text";
import { resolveThemeColors } from "@/constants/theme";
import { useSyncSystemBackground } from "@/hooks/use-sync-system-background";
import { useColors, useThemeStore } from "@/stores/theme-store";

function SystemBackgroundHarness() {
  const colors = useColors();
  useSyncSystemBackground(colors.background);
  return <ThemedText testID="bg-value">{colors.background}</ThemedText>;
}

describe("theme cleanup UI behavior (N4-03, N4-05)", () => {
  beforeEach(() => {
    mockSetBackgroundColorAsync.mockClear();
    useThemeStore.setState({ themeId: "smashPulse", mode: "light", ready: true });
  });

  it("renders ThemedText using useColors() without ThemePaletteProvider", async () => {
    await render(<ThemedText testID="themed-label">Theme details</ThemedText>);
    expect(screen.getByTestId("themed-label")).toBeTruthy();
    expect(screen.getByText("Theme details")).toBeTruthy();
  });

  it("calls SystemUI.mockSetBackgroundColorAsync on mount and whenever theme or mode changes", async () => {
    await render(<SystemBackgroundHarness />);

    expect(mockSetBackgroundColorAsync).toHaveBeenCalledWith(
      resolveThemeColors("smashPulse", "light").background,
    );

    await act(() => {
      useThemeStore.setState({ mode: "dark" });
    });
    expect(mockSetBackgroundColorAsync).toHaveBeenCalledWith(
      resolveThemeColors("smashPulse", "dark").background,
    );

    await act(() => {
      useThemeStore.setState({ themeId: "aurora", mode: "dark" });
    });
    expect(mockSetBackgroundColorAsync).toHaveBeenCalledWith(
      resolveThemeColors("aurora", "dark").background,
    );
  });
});
