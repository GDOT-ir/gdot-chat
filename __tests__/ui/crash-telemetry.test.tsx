import React from "react";
import { Alert, Share } from "react-native";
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

    // Isolated fixture: the homeserver for this test is chat.example.com.
    await render(
      <CrashReportsCard
        reporter={fakeReporter}
        dsnPolicy={{ homeserverUrl: "https://chat.example.com/v1" }}
      />,
    );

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

describe("CrashReportsCard DSN validation (SEC-18)", () => {
  const fakeReporter = () => ({
    getCrashReports: jest.fn(async () => []),
    clearCrashReports: jest.fn(async () => {}),
    exportCrashReportsJson: jest.fn(async () => "{}"),
  });

  beforeEach(() => {
    useSettingsStore.getState().resetTogglesToDefaults();
    useSettingsStore.getState().setToggle(CRASH_TELEMETRY_TOGGLE_ID, true);
  });

  async function typeAndSave(value: string) {
    await fireEvent.changeText(screen.getByTestId("settings-crash-dsn-input"), value);
    await fireEvent.press(screen.getByTestId("settings-crash-dsn-save"));
  }

  it("shows an inline error and refuses to save a DSN on a host outside the homeserver domain", async () => {
    const alertSpy = jest.spyOn(Alert, "alert").mockImplementation(() => {});
    await render(
      <CrashReportsCard
        reporter={fakeReporter()}
        dsnPolicy={{ homeserverUrl: "https://chat.fixture-home.test" }}
      />,
    );

    await fireEvent.changeText(
      screen.getByTestId("settings-crash-dsn-input"),
      "https://k3y@fixture-home.test.attacker.test/1",
    );
    expect(screen.getByTestId("settings-crash-dsn-error")).toBeTruthy();

    await fireEvent.press(screen.getByTestId("settings-crash-dsn-save"));
    expect(alertSpy).toHaveBeenCalledTimes(1);
    expect(useSettingsStore.getState().crashTelemetryDsn).toBe("");
    alertSpy.mockRestore();
  });

  it.each([
    ["http://k3y@crash.fixture-home.test/1", "plain http"],
    ["https://k3y@127.0.0.1/1", "loopback IP"],
    ["https://k3y@192.168.1.10/1", "private IP"],
    ["https://k3y@localhost/1", "localhost"],
    ["https://k3y@collector.local/1", "mDNS .local"],
    ["https://k3y:pw@crash.fixture-home.test/1", "password in DSN"],
  ])("rejects %s (%s) inline and does not save it", async (dsn) => {
    const alertSpy = jest.spyOn(Alert, "alert").mockImplementation(() => {});
    await render(
      <CrashReportsCard
        reporter={fakeReporter()}
        dsnPolicy={{ homeserverUrl: "https://fixture-home.test" }}
      />,
    );
    await typeAndSave(dsn);
    expect(screen.getByTestId("settings-crash-dsn-error")).toBeTruthy();
    expect(useSettingsStore.getState().crashTelemetryDsn).toBe("");
    alertSpy.mockRestore();
  });

  it("accepts a subdomain of the homeserver and clears the inline error", async () => {
    await render(
      <CrashReportsCard
        reporter={fakeReporter()}
        dsnPolicy={{ homeserverUrl: "https://chat.fixture-home.test" }}
      />,
    );
    await fireEvent.changeText(
      screen.getByTestId("settings-crash-dsn-input"),
      "https://k3y@10.0.0.5/1",
    );
    expect(screen.getByTestId("settings-crash-dsn-error")).toBeTruthy();

    await typeAndSave("https://k3y@crash.fixture-home.test/9");
    expect(screen.queryByTestId("settings-crash-dsn-error")).toBeNull();
    expect(useSettingsStore.getState().crashTelemetryDsn).toBe(
      "https://k3y@crash.fixture-home.test/9",
    );
  });

  it("uses the reporter's homeserver policy when no override is given", async () => {
    const reporter = {
      ...fakeReporter(),
      getDsnPolicy: jest.fn(() => ({ homeserverUrl: "https://policy-home.test" })),
    };
    await render(<CrashReportsCard reporter={reporter} />);
    await typeAndSave("https://k3y@glitchtip.policy-home.test/2");
    expect(reporter.getDsnPolicy).toHaveBeenCalled();
    expect(useSettingsStore.getState().crashTelemetryDsn).toBe(
      "https://k3y@glitchtip.policy-home.test/2",
    );
  });

  it("warns when a previously saved DSN is no longer allowed", async () => {
    useSettingsStore
      .getState()
      .setCrashTelemetryDsn("https://k3y@collector.elsewhere.test/1");
    await render(
      <CrashReportsCard
        reporter={fakeReporter()}
        dsnPolicy={{ homeserverUrl: "https://fixture-home.test" }}
      />,
    );
    expect(screen.getByTestId("settings-crash-dsn-error")).toBeTruthy();
  });
});
