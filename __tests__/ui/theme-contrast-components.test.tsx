/**
 * Theme contrast wiring (GC-248): buttons and the tab bar must use the contrast-safe tokens.
 * Checked across every palette in light and dark mode with isolated theme-store state.
 */
import React from "react";
import { StyleSheet } from "react-native";
import { fireEvent, render, screen } from "@testing-library/react-native";

import DevicesScreen from "@/app/devices";
import { GroupInviteBanner } from "@/components/chat/group-invite-banner";
import { SettingsRow } from "@/components/settings-row";
import { SwipeTabBar } from "@/components/swipe-tab-bar";
import { APP_THEMES, resolveThemeColors } from "@/constants/theme";
import { useThemeStore } from "@/stores/theme-store";
import { EMPTY_DEVICE_LINK_STATE, mockAppServices, mockDeviceLinkService, randomId, renderWithServices } from "./helpers";

jest.mock("@/lib/providers/auth-provider", () => ({
  useAuth: () => ({ refresh: jest.fn(async () => undefined), isLoggedIn: true, isLoading: false, signOut: jest.fn() }),
}));

const MODES = ["light", "dark"] as const;
const COMBOS = APP_THEMES.flatMap((t) => MODES.map((mode) => [t.id, mode] as const));

function setTheme(themeId: (typeof APP_THEMES)[number]["id"], mode: "light" | "dark") {
  useThemeStore.setState({ themeId, mode, ready: true });
  return resolveThemeColors(themeId, mode);
}

function flat(node: { props: { style?: unknown } }) {
  return (StyleSheet.flatten(node.props.style as never) ?? {}) as Record<string, unknown>;
}

afterEach(() => {
  useThemeStore.setState({ themeId: "smashPulse", mode: "light" });
});

describe("GroupInviteBanner Accept button", () => {
  it.each(COMBOS)("%s %s: Accept text uses onPrimary on the primary background", async (themeId, mode) => {
    const colors = setTheme(themeId, mode);
    await render(
      <GroupInviteBanner invitedByUserId={randomId("user")} onAccept={jest.fn()} onLeave={jest.fn()} onLeaveAndBlock={jest.fn()} />,
    );
    const button = screen.getByTestId("group-invite-accept");
    expect(flat(button).backgroundColor).toBe(colors.primary);
    expect(flat(screen.getByText("Accept")).color).toBe(colors.onPrimary);
  });
});

describe("Devices danger buttons", () => {
  const dev = (o: Record<string, unknown>) => ({
    deviceId: randomId("dev"),
    name: "Phone",
    hwLevel: "STRONGBOX" as const,
    state: "ACTIVE" as const,
    activatesAt: null,
    isThisDevice: false,
    ...o,
  });

  it.each(COMBOS)("%s %s: danger button text uses onError on the error background", async (themeId, mode) => {
    const colors = setTheme(themeId, mode);
    const me = dev({ isThisDevice: true, name: "My phone" });
    const pending = dev({ name: "Tablet", state: "PENDING", activatesAt: Date.now() + 5 * 3600_000 });
    const other = dev({ name: "Old phone" });
    const deviceLinkService = mockDeviceLinkService({
      ...EMPTY_DEVICE_LINK_STATE,
      thisDevice: me,
      devices: [me, pending, other],
      pendingOthers: [pending],
    } as never);
    await renderWithServices(<DevicesScreen />, mockAppServices({ deviceLinkService } as never));

    const veto = screen.getByTestId("veto-" + pending.deviceId);
    expect(flat(veto).backgroundColor).toBe(colors.error);
    expect(flat(screen.getByText("Cancel")).color).toBe(colors.onError);

    await fireEvent.press(screen.getByTestId("remove-" + other.deviceId));
    const remove = screen.getByTestId("remove-confirm");
    expect(flat(remove).backgroundColor).toBe(colors.error);
    expect(flat(screen.getByText("Remove device")).color).toBe(colors.onError);

    // Non-danger buttons keep onTint on their tint background.
    expect(flat(screen.getByText("Link a new device")).color).toBe(colors.onTint);
  });
});

describe("SwipeTabBar colors", () => {
  const routes = [
    { key: "contacts-1", name: "contacts" },
    { key: "chats-1", name: "chats" },
    { key: "profile-1", name: "profile" },
    { key: "settings-1", name: "settings" },
  ];

  it.each(COMBOS)("%s %s: selected tab uses tabIconSelected, others tabIconDefault", async (themeId, mode) => {
    const colors = setTheme(themeId, mode);
    const descriptors = Object.fromEntries(
      routes.map((r) => [r.key, { options: { title: r.name[0]!.toUpperCase() + r.name.slice(1) } }]),
    );
    const props = {
      state: { index: 1, routes },
      descriptors,
      emitter: { emit: jest.fn(() => ({ defaultPrevented: false })) },
      navigateToTab: jest.fn(),
      insets: { top: 0, right: 0, bottom: 0, left: 0 },
    };
    const view = await render(<SwipeTabBar {...(props as unknown as React.ComponentProps<typeof SwipeTabBar>)} />);
    expect(flat(view.getByText("Chats")).color).toBe(colors.tabIconSelected);
    for (const label of ["Contacts", "Profile", "Settings"]) {
      expect(flat(view.getByText(label)).color).toBe(colors.tabIconDefault);
    }
  });
});

describe("SettingsRow off switch", () => {
  it.each(COMBOS)("%s %s: off switch uses switchTrackOff / switchThumbOff", async (themeId, mode) => {
    const colors = setTheme(themeId, mode);
    const view = await render(
      <SettingsRow
        item={{ id: randomId("toggle"), title: "Toggle", subtitle: "Fixture", icon: "settings", hasToggle: true, enabled: false } as never}
      />,
    );
    type Node = { type?: string; props: Record<string, any>; children?: (Node | string)[] | null };
    const found: Record<string, any>[] = [];
    const walk = (n: Node | string | null) => {
      if (!n || typeof n === "string") return;
      if (n.type === "RCTSwitch" || n.props?.trackColor !== undefined) found.push(n.props);
      for (const ch of n.children ?? []) walk(ch);
    };
    walk(view.toJSON() as unknown as Node);
    expect(found).toHaveLength(1);
    const props = found[0]!;
    // iOS maps trackColor.false -> tintColor and thumbColor -> thumbTintColor; Android keeps the raw props.
    expect(props.trackColor ? props.trackColor.false : props.tintColor).toBe(colors.switchTrackOff);
    expect(props.thumbColor ?? props.thumbTintColor).toBe(colors.switchThumbOff);
  });
});
