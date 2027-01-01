/**
 * Settings -> Voice and video messages: the recording quality screen offers Original (no cap),
 * HD and Standard, stores the choice, and the Settings row shows the current choice.
 */
import React from "react";
import { fireEvent, screen } from "@testing-library/react-native";

import VideoQualityScreen from "@/app/video-quality";
import SettingsScreen from "@/app/(tabs)/settings";
import { useMediaStore } from "@/stores/media-store";
import { renderWithServices } from "./helpers";

const mockPush = jest.fn();
jest.mock("expo-router", () => ({
  useRouter: () => ({ push: mockPush, back: jest.fn(), replace: jest.fn(), navigate: jest.fn(), canGoBack: () => true }),
  useLocalSearchParams: jest.fn(() => ({})),
  usePathname: jest.fn(() => "/"),
  useSegments: jest.fn(() => []),
  Stack: { Screen: () => null },
  router: { push: mockPush, back: jest.fn() },
  useFocusEffect: () => undefined,
}));

jest.mock("@/lib/providers/auth-provider", () => ({
  useAuth: () => ({ signOut: jest.fn(async () => ({ failures: [] })) }),
}));

jest.mock("@/lib/providers/app-lock-provider", () => ({
  AppLockProvider: ({ children }: { children: React.ReactNode }) => children,
  useAppLock: () => ({
    beginSuppressBackgroundLock: jest.fn(),
    endSuppressBackgroundLock: jest.fn(),
    lockPrefs: require("@/lib/session/lock-prefs").defaultLockPrefs("android"),
    setLockPrefs: jest.fn(async () => undefined),
  }),
}));

beforeEach(() => {
  mockPush.mockClear();
  useMediaStore.getState().setVideoRecordingQuality("hd");
});

describe("video recording quality settings", () => {
  it("shows Original, HD and Standard with HD selected by default", async () => {
    await renderWithServices(<VideoQualityScreen />);
    expect(screen.getByTestId("video-quality-screen")).toBeTruthy();
    for (const q of ["original", "hd", "standard"]) {
      expect(screen.getByTestId("video-quality-" + q)).toBeTruthy();
    }
    expect(screen.getByTestId("video-quality-hd").props.accessibilityState).toMatchObject({ selected: true });
    expect(screen.getByTestId("video-quality-original").props.accessibilityState).toMatchObject({ selected: false });
    // The selected marker is what the Detox E2E reads, because Detox on Android does not expose accessibilityState.
    expect(screen.getByTestId("video-quality-hd-selected")).toBeTruthy();
    expect(screen.queryByTestId("video-quality-original-selected")).toBeNull();
    expect(screen.queryByTestId("video-quality-standard-selected")).toBeNull();
  });

  it("selecting Original stores it", async () => {
    await renderWithServices(<VideoQualityScreen />);
    await fireEvent.press(screen.getByTestId("video-quality-original"));
    expect(useMediaStore.getState().videoRecordingQuality).toBe("original");
    expect(screen.getByTestId("video-quality-original").props.accessibilityState).toMatchObject({ selected: true });
    expect(screen.getByTestId("video-quality-original-selected")).toBeTruthy();
    expect(screen.queryByTestId("video-quality-hd-selected")).toBeNull();
  });

  it("the Settings row opens the screen and shows the current choice", async () => {
    useMediaStore.getState().setVideoRecordingQuality("original");
    await renderWithServices(<SettingsScreen />);
    const row = screen.getByTestId("settings-row-voice-video");
    expect(row).toHaveTextContent(/Original/);
    await fireEvent.press(row);
    expect(mockPush).toHaveBeenCalledWith("/video-quality");
  });
});
