import React from "react";
import { fireEvent, screen, waitFor } from "@testing-library/react-native";

import { AppGate } from "@/components/app-gate";
import { UpdateCard } from "@/components/updates/update-card";
import { markUpgradeRequired, resetAppGateForTests } from "@/lib/app-gate/app-gate";
import type { UpdateService, UpdateState } from "@/lib/updates/update-service";
import { mockAppServices, renderWithServices } from "./helpers";

function makeFakeUpdateService(initial: Partial<UpdateState> = {}) {
  let state: UpdateState = {
    status: "idle",
    currentVersionName: "0.3.0",
    currentVersionCode: 1,
    available: null,
    downloadedPath: null,
    lastCheckedAt: null,
    error: null,
    supported: true,
    ...initial,
  };
  const listeners = new Set<(s: UpdateState) => void>();
  const setState = (patch: Partial<UpdateState>) => {
    state = { ...state, ...patch };
    for (const l of listeners) l(state);
    return state;
  };
  const svc = {
    getState: () => state,
    subscribe: (l: (s: UpdateState) => void) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    checkForUpdate: jest.fn(async () =>
      setState({
        status: "available",
        available: {
          type: "gdot/apk-update/v1",
          channel: "stable",
          versionName: "0.4.0",
          versionCode: 4,
          minSupportedVersionCode: 1,
          apkSha256: "a".repeat(64),
          apkSizeBytes: 1024,
          apkPath: "/v1/updates/apk/4",
          publishedAt: "2026-12-20T00:00:00Z",
          releaseNotes: "Signed intranet update",
        },
      }),
    ),
    downloadUpdate: jest.fn(async () =>
      setState({ status: "ready_to_install", downloadedPath: "/cache/updates/gdot-update-4.apk" }),
    ),
    installDownloadedUpdate: jest.fn(async () => true),
    clearCachedUpdates: jest.fn(async () => undefined),
  };
  return svc as unknown as UpdateService & {
    checkForUpdate: jest.Mock;
    downloadUpdate: jest.Mock;
    installDownloadedUpdate: jest.Mock;
  };
}

describe("UpdateCard & AppGate 426 self-update UI", () => {
  afterEach(() => {
    resetAppGateForTests();
  });

  it("UpdateCard walks through check -> available -> download -> install", async () => {
    const updateService = makeFakeUpdateService();
    const services = mockAppServices({ updateService });

    await renderWithServices(<UpdateCard />, services);

    expect(screen.getByTestId("settings-update-card")).toBeTruthy();
    await fireEvent.press(screen.getByTestId("settings-update-action"));

    await waitFor(() => {
      expect(screen.getByTestId("settings-update-status").props.children).toContain("v0.4.0");
    });

    await fireEvent.press(screen.getByTestId("settings-update-action"));
    await waitFor(() => {
      expect(screen.getByTestId("settings-update-status").props.children).toContain("ready to install");
    });

    await fireEvent.press(screen.getByTestId("settings-update-action"));
    await waitFor(() => {
      expect(updateService.installDownloadedUpdate).toHaveBeenCalledTimes(1);
    });
  });

  it("AppGate 426 screen renders Check & Download Update and triggers self-update flow", async () => {
    const updateService = makeFakeUpdateService();
    const services = mockAppServices({ updateService });
    markUpgradeRequired(JSON.stringify({ minVersion: "0.4.0" }));

    await renderWithServices(
      <AppGate ktPublicKeyBase64="dGVzdA==" isDev={false}>
        <></>
      </AppGate>,
      services,
    );

    expect(screen.getByTestId("app-gate-upgrade")).toBeTruthy();
    await fireEvent.press(screen.getByTestId("app-gate-update-btn"));

    await waitFor(() => {
      expect(updateService.checkForUpdate).toHaveBeenCalledTimes(1);
      expect(updateService.downloadUpdate).toHaveBeenCalledTimes(1);
      expect(updateService.installDownloadedUpdate).toHaveBeenCalledTimes(1);
    });
  });
});
