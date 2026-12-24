import React from "react";
import { readFileSync } from "fs";
import { join } from "path";
import { fireEvent, render, screen, waitFor } from "@testing-library/react-native";

import { AccountDataCard } from "@/components/account/account-data-card";
import {
  DELETE_ACCOUNT_WARNING_BODY,
  DELETE_ACCOUNT_WARNING_TITLE,
} from "@/components/account/delete-account-modal";
import type { AccountExportDto } from "@/lib/api/accounts-api";
import type { AccountDeleteChallengeProof } from "@/lib/auth/challenge-login";
import { useThemeStore } from "@/stores/theme-store";

jest.mock("@/lib/providers/auth-provider", () => ({
  useAuth: () => ({
    refresh: jest.fn(async () => undefined),
    isLoggedIn: true,
    isLoading: false,
    signOut: jest.fn(async () => ({ server: "revoked", failures: [] })),
    completeAccountDeletion: jest.fn(async () => ({ server: "no-session", failures: [] })),
  }),
}));

const sampleExport: AccountExportDto = {
  schemaVersion: 2,
  exportedAtUtc: "2026-12-24T12:00:00Z",
  e2eeNotice: "GDOT Chat uses end-to-end encryption.",
  account: {
    userId: "u-1",
    username: "alice",
    createdAtUtc: "2026-12-01T00:00:00Z",
    currentDeviceListVersion: 1,
    hasMasterIdentityKey: true,
    hasUserSigningKey: true,
  },
  devices: [],
  deviceLists: [],
  groups: [],
  pendingEnvelopesCount: 0,
  historyBlobs: [],
  attachments: [],
  complete: true,
};

const sampleProof: AccountDeleteChallengeProof = {
  challengeId: "22222222-2222-2222-2222-222222222222",
  nonceBase64: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
  identitySignatureBase64: "aWRzaWc=",
  dskSignatureBase64: "ZHNrc2ln",
};

describe("SEC-22 / SEC-24 AccountDataCard & DeleteAccountModal", () => {
  beforeEach(() => {
    useThemeStore.setState({ themeId: "smashPulse", mode: "light", ready: true });
  });

  it("exports and shares JSON data when Export My Data is pressed", async () => {
    const exportMyAccountData = jest.fn(async () => sampleExport);
    const shareJsonFile = jest.fn(async () => undefined);

    await render(
      <AccountDataCard
        accountsApi={{ exportMyAccountData, deleteMyAccount: jest.fn() }}
        fileIo={{ shareJsonFile }}
      />,
    );

    await fireEvent.press(screen.getByTestId("settings-export-data-button"));

    await waitFor(() => {
      expect(exportMyAccountData).toHaveBeenCalledTimes(1);
      expect(shareJsonFile).toHaveBeenCalledWith(
        "gdot-account-export.json",
        JSON.stringify(sampleExport, null, 2),
      );
    });
  });

  it("shows an error alert and never shares a file when export is incomplete or wrong schema version", async () => {
    const { Alert } = require("react-native");
    const alertSpy = jest.spyOn(Alert, "alert").mockImplementation(() => {});
    const shareJsonFile = jest.fn(async () => undefined);
    const incompleteExport = { ...sampleExport, complete: false };

    await render(
      <AccountDataCard
        accountsApi={{ exportMyAccountData: jest.fn(async () => incompleteExport), deleteMyAccount: jest.fn() }}
        fileIo={{ shareJsonFile }}
      />,
    );

    await fireEvent.press(screen.getByTestId("settings-export-data-button"));

    await waitFor(() => {
      expect(alertSpy).toHaveBeenCalledWith(
        "Export failed",
        expect.stringMatching(/did not finish completely/i),
      );
    });
    expect(shareJsonFile).not.toHaveBeenCalled();
    alertSpy.mockRestore();
  });

  it("requires typing the matching username, sends step-up proof, and wipes local only on server success", async () => {
    const getStepUpProof = jest.fn(async () => sampleProof);
    const deleteMyAccount = jest.fn(async () => ({
      deleted: true,
      deletedAtUtc: "2026-12-24T12:05:00Z",
    }));
    const onAccountDeleted = jest.fn(async () => ({
      server: "no-session" as const,
      failures: [],
    }));

    await render(
      <AccountDataCard
        accountsApi={{ exportMyAccountData: jest.fn(), deleteMyAccount }}
        fileIo={{ shareJsonFile: jest.fn() }}
        fetchCurrentUsername={async () => "alice"}
        getStepUpProof={getStepUpProof}
        onAccountDeleted={onAccountDeleted}
      />,
    );

    await fireEvent.press(screen.getByTestId("settings-delete-account-button"));

    await waitFor(() => {
      expect(screen.getByText(DELETE_ACCOUNT_WARNING_TITLE)).toBeTruthy();
      expect(screen.getByText(DELETE_ACCOUNT_WARNING_BODY)).toBeTruthy();
      expect(screen.getByText(/Type @alice to confirm/)).toBeTruthy();
    });

    const input = screen.getByTestId("delete-account-username-input");
    const confirmBtn = screen.getByTestId("delete-account-confirm-button");

    // Wrong username keeps button disabled.
    await fireEvent.changeText(input, "wrong");
    await fireEvent.press(confirmBtn);
    expect(getStepUpProof).not.toHaveBeenCalled();
    expect(deleteMyAccount).not.toHaveBeenCalled();

    // Exact match (case-insensitive with optional @) fetches step-up proof and deletes.
    await fireEvent.changeText(input, "@ALICE");
    await fireEvent.press(confirmBtn);

    await waitFor(() => {
      expect(getStepUpProof).toHaveBeenCalledTimes(1);
      expect(deleteMyAccount).toHaveBeenCalledWith({
        confirmUsername: "ALICE",
        ...sampleProof,
      });
      expect(onAccountDeleted).toHaveBeenCalledTimes(1);
    });
  });

  it("shows error and never calls delete or wipes local data when challenge signing fails", async () => {
    const getStepUpProof = jest.fn(async () => {
      throw new Error("Hardware signing failed");
    });
    const deleteMyAccount = jest.fn();
    const onAccountDeleted = jest.fn(async () => ({
      server: "no-session" as const,
      failures: [],
    }));

    await render(
      <AccountDataCard
        accountsApi={{ exportMyAccountData: jest.fn(), deleteMyAccount }}
        fileIo={{ shareJsonFile: jest.fn() }}
        fetchCurrentUsername={async () => "alice"}
        getStepUpProof={getStepUpProof}
        onAccountDeleted={onAccountDeleted}
      />,
    );

    await fireEvent.press(screen.getByTestId("settings-delete-account-button"));
    await waitFor(() => expect(screen.getByText(/Type @alice to confirm/)).toBeTruthy());

    await fireEvent.changeText(screen.getByTestId("delete-account-username-input"), "alice");
    await fireEvent.press(screen.getByTestId("delete-account-confirm-button"));

    await waitFor(() => {
      expect(screen.getByTestId("delete-account-error")).toBeTruthy();
      expect(screen.getByText("Hardware signing failed")).toBeTruthy();
    });
    expect(deleteMyAccount).not.toHaveBeenCalled();
    expect(onAccountDeleted).not.toHaveBeenCalled();
  });

  it("shows error and keeps local data when server deletion fails", async () => {
    const deleteMyAccount = jest.fn(async () => {
      throw new Error("Server unreachable");
    });
    const onAccountDeleted = jest.fn(async () => ({
      server: "no-session" as const,
      failures: [],
    }));

    await render(
      <AccountDataCard
        accountsApi={{ exportMyAccountData: jest.fn(), deleteMyAccount }}
        fileIo={{ shareJsonFile: jest.fn() }}
        fetchCurrentUsername={async () => "alice"}
        getStepUpProof={async () => sampleProof}
        onAccountDeleted={onAccountDeleted}
      />,
    );

    await fireEvent.press(screen.getByTestId("settings-delete-account-button"));
    await waitFor(() => expect(screen.getByText(/Type @alice to confirm/)).toBeTruthy());

    await fireEvent.changeText(screen.getByTestId("delete-account-username-input"), "alice");
    await fireEvent.press(screen.getByTestId("delete-account-confirm-button"));

    await waitFor(() => {
      expect(screen.getByTestId("delete-account-error")).toBeTruthy();
      expect(screen.getByText("Server unreachable")).toBeTruthy();
    });
    expect(onAccountDeleted).not.toHaveBeenCalled();
  });

  it("uses only theme tokens with zero hardcoded hex/rgb/rgba literals", () => {
    const files = [
      join(process.cwd(), "components/account/account-data-card.tsx"),
      join(process.cwd(), "components/account/delete-account-modal.tsx"),
    ];
    for (const file of files) {
      const content = readFileSync(file, "utf8");
      expect(content).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
      expect(content).not.toMatch(/rgba?\s*\(/);
    }
  });
});
