import React from "react";
import { Share } from "react-native";
import { fireEvent, render, screen, waitFor } from "@testing-library/react-native";

import { AppErrorBoundary } from "@/components/telemetry/app-error-boundary";
import { CrashReportsCard } from "@/components/telemetry/crash-reports-card";
import { ThemedText } from "@/components/themed-text";
import {
  CRASH_TELEMETRY_TOGGLE_ID,
  useSettingsStore,
} from "@/stores/settings-store";

function Boom({ shouldThrow }: { shouldThrow: boolean }) {
  if (shouldThrow) {
    throw new Error("Boom for secret@example.com");
  }
  return <ThemedText testID="recovered-child">All good</ThemedText>;
}

describe("Crash telemetry UI (FEAT-09)", () => {
  beforeEach(() => {
    useSettingsStore.getState().resetTogglesToDefaults();
  });

  it("AppErrorBoundary catches render errors, records crash, and recovers on Try again", async () => {
    const consoleErrorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    const onRecordCrash = jest.fn();

    let shouldThrow = true;
    const { rerender } = await render(
      <AppErrorBoundary onRecordCrash={onRecordCrash}>
        <Boom shouldThrow={shouldThrow} />
      </AppErrorBoundary>,
    );

    expect(screen.getByTestId("app-error-boundary-fallback")).toBeTruthy();
    expect(onRecordCrash).toHaveBeenCalledTimes(1);

    shouldThrow = false;
    await rerender(
      <AppErrorBoundary onRecordCrash={onRecordCrash}>
        <Boom shouldThrow={shouldThrow} />
      </AppErrorBoundary>,
    );
    await fireEvent.press(screen.getByTestId("app-error-boundary-retry"));

    expect(screen.getByTestId("recovered-child")).toBeTruthy();
    consoleErrorSpy.mockRestore();
  });

  it("CrashReportsCard defaults opt-in OFF, toggles ON, saves GlitchTip DSN, exports, and clears", async () => {
    const shareSpy = jest
      .spyOn(Share, "share")
      .mockResolvedValue({ action: "sharedAction" } as never);

    let reports = [
      {
        id: "abc",
        timestamp: "2026-12-22T09:00:00.000Z",
        name: "Error",
        message: "Scrubbed crash",
        stack: "",
        appVersion: "0.4.0",
        platform: "ios",
        source: "error-boundary" as const,
      },
    ];
    const fakeReporter = {
      getCrashReports: jest.fn(async () => reports),
      clearCrashReports: jest.fn(async () => {
        reports = [];
      }),
      exportCrashReportsJson: jest.fn(async () => JSON.stringify({ count: reports.length, reports })),
    };

    await render(<CrashReportsCard reporter={fakeReporter} />);

    await waitFor(() => {
      expect(screen.getByTestId("settings-crash-count").props.children).toBe("1 saved crash");
    });

    const toggle = screen.getByTestId("settings-crash-telemetry-switch");
    expect(toggle.props.value).toBe(false);
    expect(screen.queryByTestId("settings-crash-dsn-input")).toBeNull();

    // Enable opt-in crash telemetry
    await fireEvent(toggle, "valueChange", true);
    expect(useSettingsStore.getState().toggles[CRASH_TELEMETRY_TOGGLE_ID]).toBe(true);
    expect(screen.getByTestId("settings-crash-dsn-input")).toBeTruthy();

    // Save valid self-hosted GlitchTip DSN
    await fireEvent.changeText(
      screen.getByTestId("settings-crash-dsn-input"),
      "https://mykey@crash.example.com/3",
    );
    await fireEvent.press(screen.getByTestId("settings-crash-dsn-save"));
    expect(useSettingsStore.getState().crashTelemetryDsn).toBe(
      "https://mykey@crash.example.com/3",
    );

    // Export crash log
    await fireEvent.press(screen.getByTestId("settings-crash-export-btn"));
    await waitFor(() => {
      expect(shareSpy).toHaveBeenCalledTimes(1);
    });

    // Clear crash log
    await fireEvent.press(screen.getByTestId("settings-crash-clear-btn"));
    await waitFor(() => {
      expect(fakeReporter.clearCrashReports).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId("settings-crash-count").props.children).toBe("0 saved crashes");
    });

    shareSpy.mockRestore();
  });
});
