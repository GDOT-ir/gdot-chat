import React from "react";
import { fireEvent, render, waitFor } from "@testing-library/react-native";
import { LibSignalUpgradeNoticeCard } from "@/components/privacy/libsignal-upgrade-notice";
import { InMemoryLibSignalCutoverPersistence, LibSignalCutoverService } from "@/lib/session/libsignal-cutover";
import { MemorySessionStore } from "@/lib/test/memory-stores";

describe("LibSignalUpgradeNoticeCard (0.4.0 one-time notice)", () => {
  it("shows the post-quantum libsignal notice and hides it when dismissed", async () => {
    const persistence = new InMemoryLibSignalCutoverPersistence();
    persistence.legacyPresent = true;
    const cutover = new LibSignalCutoverService({
      persistence,
      hasLocalIdentity: async () => true,
      sessionStore: new MemorySessionStore(),
      replenishPreKeys: async () => {},
    });
    await cutover.runIfNeeded();

    const { getByTestId, getByText, queryByTestId } = await render(
      <LibSignalUpgradeNoticeCard cutover={cutover} />,
    );

    expect(getByTestId("libsignal-upgrade-notice")).toBeTruthy();
    expect(getByText(/quantum-safe encryption/i)).toBeTruthy();
    expect(getByText(/safety numbers did not change/i)).toBeTruthy();

    await fireEvent.press(getByTestId("libsignal-upgrade-notice-dismiss"));
    await waitFor(() => {
      expect(queryByTestId("libsignal-upgrade-notice")).toBeNull();
    });
  });

  it("renders nothing when already dismissed or fresh install", async () => {
    const persistence = new InMemoryLibSignalCutoverPersistence();
    persistence.legacyPresent = false;
    const cutover = new LibSignalCutoverService({
      persistence,
      hasLocalIdentity: async () => true,
      sessionStore: new MemorySessionStore(),
      replenishPreKeys: async () => {},
    });
    await cutover.runIfNeeded();

    const { queryByTestId } = await render(<LibSignalUpgradeNoticeCard cutover={cutover} />);
    expect(queryByTestId("libsignal-upgrade-notice")).toBeNull();
  });
});
