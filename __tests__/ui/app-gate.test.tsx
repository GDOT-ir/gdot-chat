/**
 * Step 11 UI: the app gate shows the children normally, "Update required" after a 426, and refuses
 * to run a release build without a pinned key-transparency key. Fresh gate state per test.
 */
import React from "react";
import { act, render, screen } from "@testing-library/react-native";
import { Text } from "react-native";

import { AppGate } from "@/components/app-gate";
import { getAppGateState, markUpgradeRequired, resetAppGateForTests } from "@/lib/app-gate/app-gate";

const KEY = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=";
const child = () => <Text testID="app-content">content</Text>;

beforeEach(() => resetAppGateForTests());

describe("AppGate", () => {
  it("renders the app when nothing blocks (release with key, or dev without one)", async () => {
    const a = await render(<AppGate ktPublicKeyBase64={KEY} isDev={false}>{child()}</AppGate>);
    expect(screen.getByTestId("app-content")).toBeTruthy();
    await a.unmount();
    await render(<AppGate ktPublicKeyBase64={null} isDev>{child()}</AppGate>);
    expect(screen.getByTestId("app-content")).toBeTruthy();
    expect(getAppGateState()).toEqual({ kind: "OK" });
  });

  it("a release build without the KT key does not run", async () => {
    await render(<AppGate ktPublicKeyBase64={null} isDev={false}>{child()}</AppGate>);
    expect(screen.queryByTestId("app-content")).toBeNull();
    expect(screen.getByTestId("app-gate-kt-missing")).toBeTruthy();
    expect(screen.getByText("This build is not configured")).toBeTruthy();
  });

  it("a 426 from the server replaces the app with the update screen (with the minimum version)", async () => {
    await render(<AppGate ktPublicKeyBase64={KEY} isDev={false}>{child()}</AppGate>);
    expect(screen.getByTestId("app-content")).toBeTruthy();
    const min = `9.${Math.floor(Math.random() * 90)}.0`;
    await act(() => markUpgradeRequired(JSON.stringify({ error: "UPGRADE_REQUIRED", minVersion: min })));
    expect(screen.queryByTestId("app-content")).toBeNull();
    expect(screen.getByTestId("app-gate-upgrade")).toBeTruthy();
    expect(screen.getByText("Update required")).toBeTruthy();
    expect(screen.getByText(new RegExp(`version ${min.replace(/\./g, "\\.")} or newer`))).toBeTruthy();
  });

  it("a 426 with a non-JSON body still asks for an update", async () => {
    await render(<AppGate ktPublicKeyBase64={KEY} isDev={false}>{child()}</AppGate>);
    await act(() => markUpgradeRequired("<html>upgrade</html>"));
    expect(getAppGateState()).toEqual({ kind: "UPGRADE_REQUIRED", minVersion: null });
    expect(screen.getByTestId("app-gate-upgrade")).toBeTruthy();
  });
});


describe("AppGate startup min-version check (P2-15)", () => {
  it("runs the check once on mount and shows the update screen when it raises the gate", async () => {
    const check = jest.fn(async () => {
      markUpgradeRequired(JSON.stringify({ error: "UPGRADE_REQUIRED", minVersion: "7.1.0" }));
    });
    await render(<AppGate ktPublicKeyBase64={KEY} isDev={false} checkMinVersion={check}>{child()}</AppGate>);
    expect(await screen.findByTestId("app-gate-upgrade")).toBeTruthy();
    expect(check).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId("app-content")).toBeNull();
  });

  it("a failing check never blocks the app (offline-safe)", async () => {
    const check = jest.fn(async () => {
      throw new Error("offline");
    });
    await render(<AppGate ktPublicKeyBase64={KEY} isDev={false} checkMinVersion={check}>{child()}</AppGate>);
    await act(async () => {
      await Promise.resolve();
    });
    expect(check).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("app-content")).toBeTruthy();
    expect(getAppGateState()).toEqual({ kind: "OK" });
  });
});
