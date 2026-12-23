/**
 * Step 11 UI: the composer banner appears only for a real software fallback, and appears live when
 * the audit reports it after the chat opened. Fresh fake hardware source per test.
 */
import React from "react";
import { act, render, screen } from "@testing-library/react-native";

import { SendBlockedBanner } from "@/components/identity/send-blocked-banner";
import type { HardwareFailure } from "@/lib/identity/hardware-keys";

function fakeSource(initial: HardwareFailure[] = []) {
  const failures = [...initial];
  const listeners = new Set<(f: HardwareFailure) => void>();
  return {
    recentFailures: () => failures,
    onHardwareFailure: (l: (f: HardwareFailure) => void) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    report(f: HardwareFailure) {
      failures.push(f);
      for (const l of listeners) l(f);
    },
  };
}

const failure = (code: HardwareFailure["code"]): HardwareFailure =>
  ({ code, operation: "audit", alias: `a-${Math.random()}`, backend: "software", message: "m", at: Date.now() }) as HardwareFailure;

describe("SendBlockedBanner", () => {
  it("hidden without a source, without failures, and for other hardware problems", async () => {
    await render(<SendBlockedBanner source={null} />);
    expect(screen.queryByTestId("send-blocked-banner")).toBeNull();
    const src = fakeSource([failure("KEY_INVALIDATED")]);
    await render(<SendBlockedBanner source={src} />);
    expect(screen.queryByTestId("send-blocked-banner")).toBeNull();
  });

  it("shown for SOFTWARE_FALLBACK, also when it is reported after mounting", async () => {
    const src = fakeSource();
    await render(<SendBlockedBanner source={src} />);
    expect(screen.queryByTestId("send-blocked-banner")).toBeNull();
    await act(() => src.report(failure("SOFTWARE_FALLBACK")));
    expect(screen.getByTestId("send-blocked-banner")).toBeTruthy();
    expect(screen.getByText(/Sending is turned off on this phone/)).toBeTruthy();
  });
});
