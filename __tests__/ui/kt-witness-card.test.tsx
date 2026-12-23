import React from "react";
import { fireEvent, render, waitFor } from "@testing-library/react-native";

import { KtWitnessCard } from "@/components/identity/kt-witness-card";
import type { KtWitnessStatus } from "@/lib/identity/kt-witness-verifier";

const mockRefreshHead = jest.fn(async () => "ok");
let mockStatus: KtWitnessStatus = {
  state: "verified",
  validCount: 2,
  freshCount: 2,
  quorum: 2,
  configuredCount: 2,
  newestCosignedAt: 1_700_000_000_000,
};

jest.mock("@/hooks/use-color-scheme", () => ({
  useColorScheme: () => "light",
}));

jest.mock("@/lib/services/app-services-context", () => ({
  useAppServices: () => ({
    ktVerifier: {
      enabled: true,
      witnessStatus: () => mockStatus,
      onWitnessStatus: () => () => undefined,
      refreshHead: mockRefreshHead,
    },
  }),
}));

describe("KtWitnessCard (Round 6 Part 6b)", () => {
  beforeEach(() => {
    mockRefreshHead.mockClear();
  });

  it("renders verified M-of-N witness status and refreshes on press", async () => {
    mockStatus = {
      state: "verified",
      validCount: 2,
      freshCount: 2,
      quorum: 2,
      configuredCount: 2,
      newestCosignedAt: 1_700_000_000_000,
    };
    const { getByTestId, queryByTestId } = await render(<KtWitnessCard />);
    expect(getByTestId("settings-kt-witness-status").props.children).toContain("Verified by 2 of 2 witnesses");
    expect(queryByTestId("settings-kt-witness-warning")).toBeNull();

    await fireEvent.press(getByTestId("settings-kt-witness-refresh"));
    await waitFor(() => expect(mockRefreshHead).toHaveBeenCalledTimes(1));
  });

  it("renders explicit M = 0 intranet mode clearly", async () => {
    mockStatus = {
      state: "no_witnesses",
      validCount: 0,
      freshCount: 0,
      quorum: 0,
      configuredCount: 0,
      newestCosignedAt: null,
    };
    const { getByTestId, queryByTestId } = await render(<KtWitnessCard />);
    expect(getByTestId("settings-kt-witness-status").props.children).toContain("no independent witnesses");
    expect(queryByTestId("settings-kt-witness-warning")).toBeNull();
  });

  it("shows quorum failure warning banner when witnesses fail to confirm", async () => {
    mockStatus = {
      state: "quorum_failed",
      validCount: 0,
      freshCount: 0,
      quorum: 2,
      configuredCount: 2,
      newestCosignedAt: null,
    };
    const { getByTestId } = await render(<KtWitnessCard />);
    expect(getByTestId("settings-kt-witness-status").props.children).toContain("Key log not confirmed by witnesses");
    expect(getByTestId("settings-kt-witness-warning").props.children).toContain("adding new contacts");
  });

  it("renders witness-list change confirmation UX and invokes callbacks", async () => {
    mockStatus = {
      state: "verified",
      validCount: 1,
      freshCount: 1,
      quorum: 1,
      configuredCount: 1,
      newestCosignedAt: 1_700_000_000_000,
    };
    const onConfirm = jest.fn();
    const onDismiss = jest.fn();
    const change = { witnesses: [{ id: "w1", publicKey: "pk1" }, { id: "w2", publicKey: "pk2" }], quorum: 2 };
    const { getByTestId } = await render(
      <KtWitnessCard pendingChange={change} onConfirmChange={onConfirm} onDismissChange={onDismiss} />,
    );
    expect(getByTestId("settings-kt-witness-change-box")).toBeTruthy();

    await fireEvent.press(getByTestId("settings-kt-witness-confirm-change"));
    await waitFor(() => expect(onConfirm).toHaveBeenCalledWith(change));

    await waitFor(() => expect(getByTestId("settings-kt-witness-dismiss-change").props.accessibilityState?.disabled).not.toBe(true));
    await fireEvent.press(getByTestId("settings-kt-witness-dismiss-change"));
    await waitFor(() => expect(onDismiss).toHaveBeenCalledTimes(1));
  });
});
