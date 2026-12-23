import React from "react";
import { render, screen, userEvent, waitFor } from "@testing-library/react-native";

import SettingsScreen from "@/app/(tabs)/settings";
import { SignOutConfirmModal } from "@/components/sign-out-confirm-modal";

const mockSignOut = jest.fn();

jest.mock("@/lib/providers/auth-provider", () => ({
  useAuth: () => ({
    refresh: jest.fn(async () => undefined),
    isLoggedIn: true,
    isLoading: false,
    signOut: (...args: unknown[]) => mockSignOut(...args),
  }),
}));
// Cards with their own data loading are irrelevant here.
jest.mock("@/components/security-summary-card", () => ({ SecuritySummaryCard: () => null }));
jest.mock("@/components/storage-summary-card", () => ({ StorageSummaryCard: () => null }));
jest.mock("@/components/profile-themes-card", () => ({ ThemesCard: () => null }));
jest.mock("@/components/identity/app-lock-card", () => ({ AppLockCard: () => null }));

describe("SEC-04 sign-out confirmation", () => {
  beforeEach(() => {
    mockSignOut.mockReset();
    mockSignOut.mockResolvedValue({ server: "revoked", failures: [] });
  });

  it("the modal warns that every message on this phone will be deleted", async () => {
    const onCancel = jest.fn();
    const onConfirm = jest.fn();
    const user = userEvent.setup();
    await render(<SignOutConfirmModal visible onCancel={onCancel} onConfirm={onConfirm} />);

    expect(screen.getByText(/All messages on this phone will be deleted/)).toBeTruthy();
    await user.press(screen.getByLabelText("Cancel"));
    expect(onCancel).toHaveBeenCalledTimes(1);
    await user.press(screen.getByLabelText("Delete and log out"));
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it("buttons are disabled while the wipe runs", async () => {
    const onConfirm = jest.fn();
    const user = userEvent.setup();
    await render(<SignOutConfirmModal visible busy onCancel={jest.fn()} onConfirm={onConfirm} />);
    await user.press(screen.getByLabelText("Delete and log out"));
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("Settings: Log out opens the warning; Cancel does not sign out", async () => {
    const user = userEvent.setup();
    await render(<SettingsScreen />);
    expect(screen.queryByText(/All messages on this phone will be deleted/)).toBeNull();

    await user.press(screen.getByLabelText("Log out"));
    expect(screen.getByText(/All messages on this phone will be deleted/)).toBeTruthy();
    await user.press(screen.getByLabelText("Cancel"));
    expect(mockSignOut).not.toHaveBeenCalled();
  });

  it("Settings: confirming runs the destructive sign-out exactly once", async () => {
    const user = userEvent.setup();
    await render(<SettingsScreen />);
    await user.press(screen.getByLabelText("Log out"));
    await user.press(screen.getByLabelText("Delete and log out"));
    await waitFor(() => expect(mockSignOut).toHaveBeenCalledTimes(1));
  });
});
