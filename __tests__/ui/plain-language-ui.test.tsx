/**
 * Plain-language UI: the single Advanced section at the bottom of Settings, the
 * "What's this?" explanations, renamed labels, and friendly error messages.
 * Uses its own fixture data (random ids) and does not depend on existing data.
 */
import React from "react";
import { fireEvent, screen, waitFor } from "@testing-library/react-native";

import SettingsScreen from "@/app/(tabs)/settings";
import ProfileScreen from "@/app/(tabs)/profile";
import DevicesScreen from "@/app/devices";
import { SealedSenderCard } from "@/components/privacy/sealed-sender-card";
import { WhatsThis } from "@/components/whats-this";
import { friendlyErrorMessage } from "@/lib/ui/friendly-error";
import { mockAppServices, randomId, renderWithServices } from "./helpers";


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
    isUnlocked: true,
    dbReady: true,
  }),
}));

const expoRouter = jest.requireMock("expo-router") as {
  useRouter: () => { push: jest.Mock };
  useLocalSearchParams: jest.Mock;
};

afterEach(() => {
  expoRouter.useLocalSearchParams.mockReturnValue({});
});

describe("Settings → Advanced", () => {
  it("is one collapsed section at the bottom, and moved items are hidden until it is opened", async () => {
    await renderWithServices(<SettingsScreen />, mockAppServices());
    const toggle = await screen.findByTestId("settings-advanced-toggle");
    expect(toggle.props.accessibilityState).toEqual(expect.objectContaining({ expanded: false }));
    expect(screen.getByText("Advanced settings")).toBeTruthy();
    expect(screen.queryByTestId("settings-advanced-content")).toBeNull();
    for (const id of [
      "federation-status-card",
      "settings-sealed-rotate-key",
      "settings-advanced-device-rules",
      "settings-advanced-rotate-account-key",
      "settings-advanced-rotate-device-key",
      "settings-toggle-intranet-local-backup-only",
      "settings-mesh-open-diagnostics",
      "settings-advanced-ids",
    ]) {
      expect(screen.queryByTestId(id)).toBeNull();
    }
    // The nearby offline messaging on/off switch stays on the main Settings screen.
    expect(screen.getByTestId("settings-mesh-master-toggle")).toBeTruthy();
    expect(screen.getByText("Nearby offline messaging")).toBeTruthy();

    await fireEvent.press(toggle);
    expect(await screen.findByTestId("settings-advanced-content")).toBeTruthy();
    expect(screen.getByTestId("settings-advanced-toggle").props.accessibilityState).toEqual(
      expect.objectContaining({ expanded: true }),
    );
    for (const id of [
      "settings-sealed-rotate-key",
      "settings-advanced-device-rules",
      "settings-advanced-rotate-account-key",
      "settings-advanced-rotate-device-key",
      "settings-toggle-intranet-local-backup-only",
      "settings-mesh-advanced",
      "settings-advanced-ids",
    ]) {
      expect(screen.getByTestId(id)).toBeTruthy();
    }
    expect(screen.getByText("Cancel old invite links")).toBeTruthy();
    expect(screen.getByText("Rules for adding and removing devices")).toBeTruthy();
    expect(screen.getByText("Replace account key")).toBeTruthy();
    expect(screen.getByText("Replace this phone's security key")).toBeTruthy();
    expect(screen.getByText("Keep backups on this phone only")).toBeTruthy();

    await fireEvent.press(screen.getByTestId("settings-advanced-toggle"));
    await waitFor(() => expect(screen.queryByTestId("settings-advanced-content")).toBeNull());
  });

  it("keeps the safe default for local-only backups (off) when Advanced is never opened", async () => {
    await renderWithServices(<SettingsScreen />, mockAppServices());
    await screen.findByTestId("settings-advanced-toggle");
    await fireEvent.press(screen.getByTestId("settings-advanced-toggle"));
    const toggle = await screen.findByTestId("settings-toggle-intranet-local-backup-only");
    expect(toggle.props.value).toBe(false);
  });

  it("opens the moved device actions from Advanced", async () => {
    await renderWithServices(<SettingsScreen />, mockAppServices());
    await fireEvent.press(await screen.findByTestId("settings-advanced-toggle"));
    const push = expoRouter.useRouter().push;
    await fireEvent.press(screen.getByTestId("settings-advanced-device-rules"));
    expect(push).toHaveBeenLastCalledWith("/device-policy");
    await fireEvent.press(screen.getByTestId("settings-advanced-rotate-account-key"));
    expect(push).toHaveBeenLastCalledWith("/devices?advancedAction=rotate-usk");
    await fireEvent.press(screen.getByTestId("settings-advanced-rotate-device-key"));
    expect(push).toHaveBeenLastCalledWith("/devices?advancedAction=rotate-key");
  });

  it("cancels old invite links from Advanced and says what changed", async () => {
    const rotate = jest.fn(async () => randomId("code"));
    const services = mockAppServices({
      sealedSenderService: {
        isConfigured: () => true,
        getPolicy: async () => "contacts",
        setPolicy: async () => undefined,
        rotateDeliveryAccessKey: rotate,
      },
    } as never);
    await renderWithServices(<SettingsScreen />, services);
    await fireEvent.press(await screen.findByTestId("settings-advanced-toggle"));
    await fireEvent.press(screen.getByTestId("settings-sealed-rotate-key"));
    await waitFor(() => expect(rotate).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(screen.getByTestId("settings-sealed-notice").props.children).toBe(
        "Old invite links no longer work. Your contacts get the new code automatically.",
      ),
    );
  });

  it("shows a friendly message when cancelling old invite links fails", async () => {
    jest.spyOn(console, "warn").mockImplementation(() => undefined);
    const services = mockAppServices({
      sealedSenderService: {
        isConfigured: () => true,
        getPolicy: async () => "contacts",
        setPolicy: async () => undefined,
        rotateDeliveryAccessKey: async () => {
          throw new Error("nonce must be 32 bytes");
        },
      },
    } as never);
    await renderWithServices(<SettingsScreen />, services);
    await fireEvent.press(await screen.findByTestId("settings-advanced-toggle"));
    await fireEvent.press(screen.getByTestId("settings-sealed-rotate-key"));
    await waitFor(() =>
      expect(screen.getByTestId("settings-sealed-notice").props.children).toBe(
        "Could not cancel old invite links. Try again.",
      ),
    );
  });

  it("Devices no longer shows the moved entry points", async () => {
    await renderWithServices(<DevicesScreen />, mockAppServices());
    await screen.findByTestId("devices-screen").catch(() => undefined);
    expect(screen.queryByTestId("devices-rotate-usk")).toBeNull();
    expect(screen.queryByTestId("devices-policy")).toBeNull();
    expect(screen.queryByTestId("rotate-key")).toBeNull();
  });

  it("Profile no longer lists the account IDs", async () => {
    await renderWithServices(
      <ProfileScreen />,
      mockAppServices({ profileStore: { get: async () => ({}), subscribe: () => () => undefined } } as never),
    );
    await waitFor(() => expect(screen.queryByText("User ID")).toBeNull());
    expect(screen.queryByText("Device ID")).toBeNull();
    expect(screen.queryByText("Registration ID")).toBeNull();
  });
});

describe("What's this? explanations", () => {
  it("shows the explanation only after tapping, and hides it again", async () => {
    const text = "Explanation " + randomId("help");
    await renderWithServices(<WhatsThis text={text} testID="help-under-test" />);
    expect(screen.getByText("What's this?")).toBeTruthy();
    expect(screen.queryByTestId("help-under-test-text")).toBeNull();
    await fireEvent.press(screen.getByTestId("help-under-test"));
    expect(screen.getByTestId("help-under-test-text").props.children).toBe(text);
    await fireEvent.press(screen.getByTestId("help-under-test"));
    expect(screen.queryByTestId("help-under-test-text")).toBeNull();
  });

  it("explains hiding who sent a message and the group setting", async () => {
    await renderWithServices(<SettingsScreen />, mockAppServices());
    expect(await screen.findByText("Hiding who sent a message")).toBeTruthy();
    expect(screen.queryByText("Sealed Sender")).toBeNull();
    await fireEvent.press(screen.getByTestId("settings-sealed-sender-help"));
    expect(String(screen.getByTestId("settings-sealed-sender-help-text").props.children)).toMatch(/server can't see who sent you a message/);

    await fireEvent.press(screen.getByTestId("settings-group-unverified-help"));
    expect(String(screen.getByTestId("settings-group-unverified-help-text").props.children)).toMatch(/verify that member/);

    await fireEvent.press(screen.getByTestId("settings-mesh-help"));
    expect(String(screen.getByTestId("settings-mesh-help-text").props.children)).toMatch(/Bluetooth or Wi-Fi/);
  });
});

describe("Renamed labels", () => {
  it("uses the chosen names in Settings", async () => {
    await renderWithServices(<SettingsScreen />, mockAppServices());
    expect((await screen.findAllByText("Your devices")).length).toBeGreaterThan(0);
    expect(screen.queryByText("Linked devices")).toBeNull();
    expect(screen.getByText("Servers & offline messaging")).toBeTruthy();
    expect(screen.getByText("About & help")).toBeTruthy();
  });

  it("renames the hidden-sender card without offering the old rotate button", async () => {
    await renderWithServices(<SealedSenderCard />);
    expect(await screen.findByText("Hiding who sent a message")).toBeTruthy();
    expect(screen.queryByTestId("settings-sealed-rotate-key")).toBeNull();
    expect(screen.queryByText(/Rotate delivery/)).toBeNull();
  });
});

describe("Friendly error messages", () => {
  it("replaces internal errors with the fallback and logs scrubbed details", () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    const secret = "Bearer abcdefghijklmnopqrstuvwxyz0123456789" + randomId("tok");
    const shown = friendlyErrorMessage(new Error("nonce must be 32 bytes " + secret), "Could not send. Try again.", "test");
    expect(shown).toBe("Could not send. Try again.");
    expect(warn).toHaveBeenCalled();
    const logged = warn.mock.calls.map((c) => String(c[0])).join("\n");
    expect(logged).toContain("[ui-error] test");
    expect(logged).not.toContain(secret);
    warn.mockRestore();
  });

  it("rewrites known jargon and keeps plain messages", () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(friendlyErrorMessage(new Error("The two passphrases are not the same."), "x")).toBe("The two passwords are not the same.");
    expect(friendlyErrorMessage(new Error("Session expired. Please sign in again."), "x")).toBe("Your sign-in has expired. Please sign in again.");
    expect(friendlyErrorMessage(new Error("Wrong PIN."), "x")).toBe("Wrong PIN.");
    expect(friendlyErrorMessage(undefined, "Try again.")).toBe("Try again.");
    warn.mockRestore();
  });
});
