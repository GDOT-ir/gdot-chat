import { Stack } from "expo-router";
import React from "react";
import { fireEvent, render } from "@testing-library/react-native";
import { OnlineStatusPrivacyCard } from "@/components/privacy/online-status-privacy-card";
import { RoomHeaderOptions } from "@/components/chat/room-header";
import { usePirStatusStore } from "@/stores/pir-status-store";

const mockHeaderCapture: { fn: (() => React.ReactElement) | null } = { fn: null };


jest.mock("@/components/peer-avatar", () => ({
  PeerAvatar: () => null,
}));

jest.mock("@/hooks/use-color-scheme", () => ({
  useColorScheme: () => "light",
}));

jest.mock("@/components/themed-text", () => {
  const { Text } = require("react-native");
  return { ThemedText: Text };
});

jest.mock("@/components/themed-view", () => {
  const { View } = require("react-native");
  return { ThemedView: View };
});

describe("PIR Online Status UI (Privacy Card + ChatRoom/GroupRoom Header Parity)", () => {
  const originalScreen = Stack.Screen;
  beforeEach(() => {
    mockHeaderCapture.fn = null;
    Stack.Screen = (({ options }: { options: { headerTitle?: () => React.ReactElement } }) => {
      mockHeaderCapture.fn = options.headerTitle ?? null;
      return null;
    }) as unknown as typeof Stack.Screen;
    usePirStatusStore.getState().handleUnlock();
    usePirStatusStore.getState().setVisibility("nobody");
  });

  afterEach(() => {
    Stack.Screen = originalScreen;
  });

  it("toggles visibility between Contacts and Nobody and clears live cache reciprocally", async () => {
    const { getByTestId } = await render(<OnlineStatusPrivacyCard />);
    expect(usePirStatusStore.getState().visibility).toBe("nobody");

    await fireEvent.press(getByTestId("privacy-online-status-contacts"));
    expect(usePirStatusStore.getState().visibility).toBe("contacts");

    usePirStatusStore.getState().recordStatus({ contactId: "alice", online: true, lastActiveBucketUnixS: 1700000100, fetchedAtMs: Date.now() });
    expect(usePirStatusStore.getState().liveByContact["alice"]?.online).toBe(true);

    await fireEvent.press(getByTestId("privacy-online-status-nobody"));
    expect(usePirStatusStore.getState().visibility).toBe("nobody");
    expect(usePirStatusStore.getState().liveByContact["alice"]).toBeUndefined();
  });

  it("renders online indicator and status text identically in 1:1 ChatRoom and GroupRoom headers", async () => {
    await render(<RoomHeaderOptions title="Alice" avatarUserId="alice-1" statusLabel="Online" statusOnline />);
    expect(mockHeaderCapture.fn).not.toBeNull();
    const chatHeader = await render(mockHeaderCapture.fn!());
    expect(chatHeader.getByTestId("room-header-online-dot")).toBeTruthy();
    expect(chatHeader.getByTestId("room-header-status-text").props.children).toBe("Online");

    mockHeaderCapture.fn = null;
    await render(<RoomHeaderOptions title="Sharif CS" statusLabel="3 online" statusOnline />);
    expect(mockHeaderCapture.fn).not.toBeNull();
    const groupHeader = await render(mockHeaderCapture.fn!());
    expect(groupHeader.getByTestId("room-header-online-dot")).toBeTruthy();
    expect(groupHeader.getByTestId("room-header-status-text").props.children).toBe("3 online");
  });
});
