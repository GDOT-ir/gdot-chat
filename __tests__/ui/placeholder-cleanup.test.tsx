
/**
 * Storage card, auto-download setting, group chat-list rows, profile dot, and settings fallback.
 * Each test builds its own fixture data.
 */
import React from "react";
import { screen, fireEvent, waitFor } from "@testing-library/react-native";

import { StorageSummaryCard } from "@/components/storage-summary-card";
import { ProfileAvatar } from "@/components/profile-avatar";
import { SettingsRow } from "@/components/settings-row";
import AutoDownloadScreen from "@/app/auto-download";
import SettingsScreen from "@/app/(tabs)/settings";
import { settingsSections } from "@/constants/profile-data";
import { renderWithServices, mockAppServices } from "./helpers";
import { useMediaStore } from "@/stores/media-store";
import { localGroupToSummary } from "@/lib/chat/local-chat-groups";
import type { LocalGroup } from "@/lib/db/group-store";

jest.mock("@/lib/providers/auth-provider", () => ({
  useAuth: () => ({ signOut: jest.fn(async () => ({ failures: [] })) }),
}));

jest.mock("expo-file-system", () => {
  class Directory {
    exists = true;
    list() { return []; }
  }
  class File {
    size = 0;
  }
  return {
    Directory,
    File,
    Paths: {
      document: new Directory(),
      cache: new Directory(),
      availableDiskSpace: 8 * 1024 * 1024 * 1024,
      totalDiskSpace: 32 * 1024 * 1024 * 1024,
    },
  };
});

const expoRouter = jest.requireMock("expo-router") as { useRouter: () => { push: jest.Mock } };

describe("storage summary card", () => {
  it("shows measured app usage and device free space", async () => {
    await renderWithServices(<StorageSummaryCard />, mockAppServices());
    await waitFor(() => expect(screen.getByTestId("settings-storage-used")).toHaveTextContent("0 B used by this app"));
    expect(screen.getByTestId("settings-storage-free")).toHaveTextContent("8.0 GB free of 32 GB");
    expect(screen.getByTestId("settings-storage-percent")).toHaveTextContent("0%");
    expect(screen.queryByText("12.4 GB used")).toBeNull();
    expect(screen.queryByText("25%")).toBeNull();
  });
});

describe("auto-download setting", () => {
  it("opens the choice screen and saves Wi-Fi and mobile data", async () => {
    useMediaStore.setState({ autoDownloadPolicy: "wifi" });
    await renderWithServices(<SettingsScreen />, mockAppServices());
    expect(screen.getByTestId("settings-row-auto-download")).toHaveTextContent(/Wi-Fi only/);
    await fireEvent.press(screen.getByTestId("settings-row-auto-download"));
    expect(expoRouter.useRouter().push).toHaveBeenCalledWith("/auto-download");

    await renderWithServices(<AutoDownloadScreen />, mockAppServices());
    expect(screen.getByTestId("auto-download-screen")).toBeTruthy();
    await fireEvent.press(screen.getByTestId("auto-download-always"));
    expect(useMediaStore.getState().autoDownloadPolicy).toBe("always");
    await fireEvent.press(screen.getByTestId("auto-download-never"));
    expect(useMediaStore.getState().autoDownloadPolicy).toBe("never");
  });
});

describe("settings descriptions and appearance", () => {
  it("describes only features that exist and shows the chosen theme name", async () => {
    const items = settingsSections.flatMap((section) => section.items);
    const byId = Object.fromEntries(items.map((item) => [item.id, item]));
    expect(byId["edit-profile"].subtitle).toBe("Display name, bio, phone, and birthday");
    expect(byId.notifications.subtitle).toBe("Show notifications for new messages");
    expect(byId.appearance.subtitle).toBe("Choose the color theme");
    expect(byId.appearance.value).toBeUndefined();
    expect(byId["voice-video"].subtitle).toBe("Video recording quality");
    expect(byId["fast-mode"].title).toBe("Lighter mode");
    expect(byId["fast-mode"].subtitle).toBe("Fewer animations and effects, for slower phones");

    await renderWithServices(<SettingsScreen />, mockAppServices());
    expect(screen.getByTestId("settings-row-appearance")).not.toHaveTextContent(/System/);
    expect(screen.getByTestId("settings-row-appearance")).toHaveTextContent(/Smash Pulse/);
  });
});

describe("settings row without an action", () => {
  it("does not open the developer fallback message", async () => {
    await renderWithServices(
      <SettingsRow item={{ id: "inert", title: "Inert row", subtitle: "No screen", icon: "info" }} />,
      mockAppServices(),
    );
    const row = screen.getByTestId("settings-row-inert");
    expect(row.props.accessibilityState?.disabled ?? row.props.disabled).toBeTruthy();
  });
});

describe("profile avatar", () => {
  it("does not draw an online dot", async () => {
    await renderWithServices(<ProfileAvatar initials="AB" />, mockAppServices());
    expect(screen.getByText("AB")).toBeTruthy();
    expect(screen.queryByTestId("profile-status-dot")).toBeNull();
  });
});

describe("group chat list data", () => {
  it("keeps the stored group preview and unread count", () => {
    const group: LocalGroup = {
      id: "group-" + Math.random().toString(16).slice(2),
      encryptedMetadata: null,
      createdByUserId: "user-" + Math.random().toString(16).slice(2),
      createdAt: 1,
      myRole: "member",
      lastMessagePreview: "See you at 6",
      lastMessageAt: 2,
      unreadCount: 4,
    };
    expect(localGroupToSummary(group)).toMatchObject({
      lastMessagePreview: "See you at 6",
      unreadCount: 4,
    });
  });
});
