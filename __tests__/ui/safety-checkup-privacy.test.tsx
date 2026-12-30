/**
 * Safety checkup, Privacy screen, Settings device count, and the Settings QR button.
 * Each test builds its own fixture data.
 */
import React from "react";
import { fireEvent, screen, waitFor } from "@testing-library/react-native";

import SafetyCheckupScreen from "@/app/safety-checkup";
import PrivacyScreen from "@/app/privacy";
import SettingsScreen from "@/app/(tabs)/settings";
import { mockAppServices, mockDeviceLinkService, randomId, renderWithServices, trustStatus } from "./helpers";
import { useSettingsStore } from "@/stores/settings-store";
import { defaultLockPrefs } from "@/lib/session/lock-prefs";

const mockLockPrefs = defaultLockPrefs("android");

jest.mock("@/lib/providers/auth-provider", () => ({
  useAuth: () => ({ signOut: jest.fn(async () => ({ failures: [] })) }),
}));

jest.mock("@/lib/providers/app-lock-provider", () => ({
  AppLockProvider: ({ children }: { children: React.ReactNode }) => children,
  useAppLock: () => ({
    beginSuppressBackgroundLock: jest.fn(),
    endSuppressBackgroundLock: jest.fn(),
    lockPrefs: mockLockPrefs,
    setLockPrefs: jest.fn(async () => undefined),
    isUnlocked: true,
    dbReady: true,
  }),
}));

const expoRouter = jest.requireMock("expo-router") as {
  useRouter: () => { push: jest.Mock };
};

function conversation(peerUserId: string) {
  return {
    id: randomId("chat"),
    peerUserId,
    peerUsername: randomId("name"),
    peerDeviceId: randomId("dev"),
    lastMessagePreview: "",
    lastMessageAt: Date.now(),
    unreadCount: 0,
  };
}

describe("Safety checkup screen", () => {
  it("shows real statuses and opens the matching screens", async () => {
    const verified = randomId("user");
    const unverified = randomId("user");
    const group = "group:" + randomId("g");
    const devices = [
      { deviceId: randomId("d"), name: "Phone", state: "ACTIVE" as const, activatesAt: null, hwLevel: "TEE" as const, isThisDevice: true },
      { deviceId: randomId("d"), name: "Tablet", state: "ACTIVE" as const, activatesAt: null, hwLevel: "TEE" as const, isThisDevice: false },
      { deviceId: randomId("d"), name: "Laptop", state: "PENDING" as const, activatesAt: Date.now(), hwLevel: "TEE" as const, isThisDevice: false },
    ];
    const statuses = new Map([
      [verified, trustStatus(verified, { verified: true })],
      [unverified, trustStatus(unverified, { verified: false })],
    ]);
    const services = mockAppServices({
      deviceLinkService: mockDeviceLinkService({ loaded: true, devices }),
      conversationStore: {
        listAll: jest.fn(async () => [conversation(verified), conversation(unverified), conversation(group)]),
      },
      contactTrust: {
        status: jest.fn(async (userId: string) => statuses.get(userId) ?? trustStatus(userId)),
      },
      backupService: {
        status: jest.fn(async () => ({ lastBackupAt: Date.now() - 3 * 86_400_000, lastBackupBytes: 10 })),
      },
      sealedSenderService: {
        getPolicy: jest.fn(async () => "anyone" as const),
        isConfigured: () => true,
      },
    } as never);

    await renderWithServices(<SafetyCheckupScreen />, services);

    await waitFor(() => expect(screen.getByTestId("safety-checkup-devices-detail")).toHaveTextContent("3 devices on your account."));
    expect(screen.getByTestId("safety-checkup-app-lock-detail")).toHaveTextContent("On. Locks after leaving: Immediately. Locks when idle: Off.");
    expect(screen.getByTestId("safety-checkup-recovery-detail")).toHaveTextContent(/Not checked/);
    expect(screen.getByTestId("safety-checkup-backup-detail")).toHaveTextContent("Last backup 3 days ago.");
    expect(screen.getByTestId("safety-checkup-contacts-detail")).toHaveTextContent("1 contact is not verified with a safety number.");
    expect(screen.getByTestId("safety-checkup-emergency-erase-detail")).toHaveTextContent(/never shows whether an emergency erase PIN is set/);
    expect(screen.getByTestId("safety-checkup-emergency-erase-mark")).toHaveTextContent("ℹ️");
    expect(screen.getByTestId("safety-checkup-who-can-message-detail")).toHaveTextContent(/Anyone can send you a message request/);

    await fireEvent.press(screen.getByTestId("safety-checkup-devices"));
    expect(expoRouter.useRouter().push).toHaveBeenCalledWith("/devices");
    await fireEvent.press(screen.getByTestId("safety-checkup-privacy"));
    expect(expoRouter.useRouter().push).toHaveBeenCalledWith("/privacy");
  });

  it("shows Not checked when a source fails", async () => {
    const services = mockAppServices({
      backupService: { status: jest.fn(async () => { throw new Error("locked"); }) },
      conversationStore: { listAll: jest.fn(async () => { throw new Error("locked"); }) },
    } as never);
    await renderWithServices(<SafetyCheckupScreen />, services);
    await waitFor(() => expect(screen.getByTestId("safety-checkup-backup-detail")).toHaveTextContent("Not checked"));
    expect(screen.getByTestId("safety-checkup-contacts-detail")).toHaveTextContent("Not checked");
  });
});

describe("Privacy screen", () => {
  it("gathers blocked contacts, who can message you, invite links, and the group toggle", async () => {
    const services = mockAppServices({
      sealedSenderService: {
        isConfigured: () => true,
        getPolicy: jest.fn(async () => "contacts" as const),
        setPolicy: jest.fn(async () => undefined),
      },
    } as never);
    await renderWithServices(<PrivacyScreen />, services);
    expect(screen.getByTestId("privacy-screen")).toBeTruthy();
    expect(screen.getByTestId("settings-blocked-users-card")).toBeTruthy();
    await waitFor(() => expect(screen.getByTestId("settings-sealed-sender-card")).toBeTruthy());
    expect(screen.queryByText("Strict")).toBeNull();
    expect(screen.queryByText(/last seen/i)).toBeNull();

    const before = useSettingsStore.getState().toggles["group-unverified-block"] === true;
    await fireEvent(screen.getByTestId("privacy-group-unverified-toggle"), "valueChange", !before);
    expect(useSettingsStore.getState().toggles["group-unverified-block"]).toBe(!before);

    await fireEvent.press(screen.getByTestId("privacy-cancel-invite-links"));
    expect(expoRouter.useRouter().push).toHaveBeenCalledWith("/(tabs)/settings?openAdvanced=1");
    expect(screen.queryByTestId("settings-sealed-rotate-key")).toBeNull();
  });
});

describe("Settings entry points", () => {
  it("opens Safety checkup, Privacy, and Contact QR, and shows the real device count", async () => {
    const devices = [
      { deviceId: randomId("d"), name: "Phone", state: "ACTIVE" as const, activatesAt: null, hwLevel: "TEE" as const, isThisDevice: true },
      { deviceId: randomId("d"), name: "Other", state: "ACTIVE" as const, activatesAt: null, hwLevel: "TEE" as const, isThisDevice: false },
    ];
    const services = mockAppServices({
      deviceLinkService: mockDeviceLinkService({ loaded: true, devices }),
      sealedSenderService: {
        isConfigured: () => true,
        getPolicy: jest.fn(async () => "contacts" as const),
        setPolicy: jest.fn(async () => undefined),
      },
    } as never);
    await renderWithServices(<SettingsScreen />, services);

    await fireEvent.press(screen.getByTestId("settings-security-summary-card"));
    expect(expoRouter.useRouter().push).toHaveBeenCalledWith("/safety-checkup");

    await fireEvent.press(screen.getByTestId("settings-row-privacy"));
    expect(expoRouter.useRouter().push).toHaveBeenCalledWith("/privacy");
    expect(screen.queryByText("Strict")).toBeNull();

    await waitFor(() => expect(screen.getByText("2")).toBeTruthy());
    expect(screen.getByTestId("settings-row-devices")).toHaveTextContent(/2$/);

    await fireEvent.press(screen.getByTestId("settings-header-qr"));
    expect(expoRouter.useRouter().push).toHaveBeenCalledWith("/contact-qr");
  });

  it("does not show a device count before the device list is loaded", async () => {
    const services = mockAppServices({
      deviceLinkService: mockDeviceLinkService({ loaded: false, devices: [] }),
    } as never);
    await renderWithServices(<SettingsScreen />, services);
    expect(screen.getByTestId("settings-row-devices")).not.toHaveTextContent(/\d/);
  });
});
