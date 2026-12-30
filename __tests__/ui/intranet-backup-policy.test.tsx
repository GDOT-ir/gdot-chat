import React from "react";
import { fireEvent, screen, waitFor } from "@testing-library/react-native";

import SettingsScreen from "@/app/(tabs)/settings";
import BackupScreen from "@/app/backup";
import {
  INTRANET_LOCAL_BACKUP_ONLY_TOGGLE_ID,
  INTRANET_LOCAL_ONLY_REASON,
  makeDynamicDestinationPolicy,
} from "@/lib/backup/backup-destinations";
import { useSettingsStore } from "@/stores/settings-store";
import { mockAppServices, randomId, renderWithServices } from "./helpers";

jest.mock("expo-router", () => {
  // Same stand-ins as __tests__/ui/setup.ts, plus this file's navigation overrides below.
  const router = { push: jest.fn(), replace: jest.fn(), back: jest.fn(), canGoBack: jest.fn(() => true) };
  return {
    useRouter: () => router,
    useLocalSearchParams: jest.fn(() => ({})),
    usePathname: jest.fn(() => "/"),
    useSegments: jest.fn(() => []),
    Stack: { Screen: () => null },
    router,
    useFocusEffect: (cb: () => void | (() => void)) => {
      const React = require("react");
      React.useEffect(() => {
        const cleanup = cb();
        return typeof cleanup === "function" ? cleanup : undefined;
      }, [cb]);
    },
  };
});

jest.mock("@/lib/providers/auth-provider", () => ({
  useAuth: () => ({ signOut: jest.fn(async () => ({ failures: [] })) }),
}));

jest.mock("@/components/backup/backup-card", () => ({ BackupCard: () => null }));
jest.mock("@/components/servers/servers-card", () => ({ ServersCard: () => null }));
jest.mock("@/components/identity/app-lock-card", () => ({ AppLockCard: () => null }));
jest.mock("@/components/security-summary-card", () => ({ SecuritySummaryCard: () => null }));
jest.mock("@/components/storage-summary-card", () => ({ StorageSummaryCard: () => null }));
jest.mock("@/components/profile-themes-card", () => ({ ThemesCard: () => null }));

const mockSavedFiles: { uri: string; name: string; size: number }[] = [];
jest.mock("@/lib/backup/backup-file-io", () => ({
  listSavedBackups: jest.fn(async () => mockSavedFiles.slice()),
  deleteBackupFile: jest.fn(async () => undefined),
  backupDestinationIo: {
    share: jest.fn(async () => undefined),
    saveLocal: jest.fn(async (uri: string) => uri),
    deleteFile: jest.fn(async () => undefined),
  },
}));

describe("Settings & Backup Intranet local-only backup toggle", () => {
  beforeEach(() => {
    useSettingsStore.getState().resetTogglesToDefaults();
    mockSavedFiles.length = 0;
  });

  it("toggles local-only backups in Settings and enforces local_save-only on BackupScreen", async () => {
    const backupDestinationPolicy = makeDynamicDestinationPolicy(() =>
      useSettingsStore.getState().getToggle(INTRANET_LOCAL_BACKUP_ONLY_TOGGLE_ID),
    );
    const backupService = {
      status: jest.fn(async () => ({ lastBackupAt: null, lastBackupBytes: null })),
    };
    const services = mockAppServices({ backupService, backupDestinationPolicy } as never);

    // 1) Render Settings and turn ON Local-only backups (Intranet mode).
    const settingsView = await renderWithServices(<SettingsScreen />, services);
    // Plain-language UI (B): local-only backups moved to Settings → Advanced.
    expect(screen.queryByTestId("settings-toggle-" + INTRANET_LOCAL_BACKUP_ONLY_TOGGLE_ID)).toBeNull();
    await fireEvent.press(screen.getByTestId("settings-advanced-toggle"));
    const toggle = screen.getByTestId("settings-toggle-" + INTRANET_LOCAL_BACKUP_ONLY_TOGGLE_ID);
    expect(toggle.props.value).toBe(false);

    await fireEvent(toggle, "valueChange", true);
    expect(useSettingsStore.getState().getToggle(INTRANET_LOCAL_BACKUP_ONLY_TOGGLE_ID)).toBe(true);
    expect(backupDestinationPolicy.allowedDestinations()).toEqual(["local_save"]);
    await settingsView.unmount();

    // 2) Render BackupScreen with an isolated saved backup fixture; Share must be hidden and notice shown.
    const fileId = randomId("backup");
    mockSavedFiles.push({ uri: "file:///local/" + fileId + ".gdotbackup", name: fileId + ".gdotbackup", size: 2048 });
    const backupView = await renderWithServices(<BackupScreen />, services);

    await waitFor(() => {
      expect(screen.getByTestId("backup-saved-row")).toBeTruthy();
    });
    expect(screen.getByTestId("backup-local-only-notice")).toHaveTextContent(INTRANET_LOCAL_ONLY_REASON);
    expect(screen.queryByTestId("backup-saved-share")).toBeNull();
    await backupView.unmount();

    // 3) Turn OFF Local-only backups and verify Share is allowed again.
    useSettingsStore.getState().setToggle(INTRANET_LOCAL_BACKUP_ONLY_TOGGLE_ID, false);
    await renderWithServices(<BackupScreen />, services);
    await waitFor(() => {
      expect(screen.getByTestId("backup-saved-share")).toBeTruthy();
    });
    expect(screen.queryByTestId("backup-local-only-notice")).toBeNull();
  });
});
