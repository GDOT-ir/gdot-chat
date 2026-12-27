/**
 * Tabs layout navigator wiring (post-signup lock-screen loop).
 *
 * app/(tabs)/_layout.tsx used to build its swipeable tabs from the standalone
 * "@react-navigation/material-top-tabs" package via withLayoutContext. Expo Router 58 ships its own
 * copy of React Navigation, so that navigator could not see Expo Router's NavigationContainer and
 * threw "Couldn't register the navigator. Have you wrapped your app with 'NavigationContainer'?"
 * as soon as unlock opened the tabs, which bounced the user back to /lock.
 */
import { readFileSync } from "node:fs";
import path from "node:path";

import { fireEvent, render } from "@testing-library/react-native";
import React from "react";

import TabLayout from "@/app/(tabs)/_layout";
import { SwipeTabBar } from "@/components/swipe-tab-bar";
import { resolveThemeColors } from "@/constants/theme";
import { useThemeStore } from "@/stores/theme-store";

type TopTabsProps = {
  tabBarPosition?: string;
  tabBar?: (props: unknown) => React.ReactNode;
  screenOptions?: Record<string, unknown>;
  children?: React.ReactNode;
};
type ScreenProps = { name: string; options?: Record<string, unknown> };

const mockTopTabsProps: TopTabsProps[] = [];
const mockScreens: ScreenProps[] = [];
const mockAuth = { isLoading: false, isLoggedIn: true };

jest.mock("@/lib/providers/auth-provider", () => ({
  useAuth: () => mockAuth,
}));

jest.mock("expo-router", () => {
  const ReactMod = require("react");
  return {
    __esModule: true,
    Redirect: ({ href }: { href: string }) => ReactMod.createElement("Redirect", { href }),
  };
});

jest.mock("expo-router/js-top-tabs", () => {
  const ReactMod = require("react");
  function TopTabs(props: TopTabsProps) {
    mockTopTabsProps.push(props);
    return ReactMod.createElement(ReactMod.Fragment, null, props.children);
  }
  TopTabs.Screen = function Screen(props: ScreenProps) {
    mockScreens.push(props);
    return null;
  };
  return { __esModule: true, TopTabs };
});

const repoRoot = path.resolve(__dirname, "..", "..");
const tabsLayoutSrc = readFileSync(path.join(repoRoot, "app", "(tabs)", "_layout.tsx"), "utf8");
const swipeTabBarSrc = readFileSync(path.join(repoRoot, "components", "swipe-tab-bar.tsx"), "utf8");

beforeEach(() => {
  mockTopTabsProps.length = 0;
  mockScreens.length = 0;
  mockAuth.isLoading = false;
  mockAuth.isLoggedIn = true;
  useThemeStore.setState({ themeId: "smashPulse", mode: "dark", ready: true });
});

describe("tabs layout uses expo-router's own top tabs", () => {
  it("imports TopTabs from expo-router/js-top-tabs, not the standalone material-top-tabs package", () => {
    expect(tabsLayoutSrc).toMatch(/import\s*\{[^}]*\bTopTabs\b[^}]*\}\s*from\s*["']expo-router\/js-top-tabs["']/);
    expect(tabsLayoutSrc).not.toMatch(/@react-navigation\//);
    expect(tabsLayoutSrc).not.toMatch(/createMaterialTopTabNavigator|withLayoutContext/);
    expect(tabsLayoutSrc).toMatch(/<TopTabs[\s>]/);
  });

  it("custom tab bar types come from expo-router's bundled material top tabs", () => {
    expect(swipeTabBarSrc).toMatch(/import type \{ MaterialTopTabBarProps \} from ["']expo-router\/js-top-tabs["']/);
    expect(swipeTabBarSrc).not.toMatch(/@react-navigation\//);
  });

  it("expo-router/js-top-tabs resolves to the navigator vendored inside expo-router", () => {
    const pkg = JSON.parse(readFileSync(path.join(repoRoot, "node_modules", "expo-router", "package.json"), "utf8"));
    const entry = pkg.exports["./js-top-tabs"];
    expect(JSON.stringify(entry)).toMatch(/layouts\/TopTabs/);
    const topTabsJs = readFileSync(
      path.join(repoRoot, "node_modules", "expo-router", "build", "layouts", "TopTabsClient.js"),
      "utf8",
    );
    // The vendored navigator is built on expo-router's own react-navigation copy and router integration.
    expect(topTabsJs).toMatch(/require\(["']\.\.\/react-navigation\/material-top-tabs\/navigators\/createMaterialTopTabNavigator["']\)/);
    expect(topTabsJs).toMatch(/integrateWithRouter/);
    expect(topTabsJs).not.toMatch(/@react-navigation\//);
  });

  it("renders without throwing \"Couldn't register the navigator\"", async () => {
    await expect(render(<TabLayout />)).resolves.toBeTruthy();
    expect(mockTopTabsProps).toHaveLength(1);
  });
});

describe("tabs layout keeps its existing behavior", () => {
  it("keeps bottom swipeable tabs, the custom tab bar and themed scene background", async () => {
    await render(<TabLayout />);
    const props = mockTopTabsProps[0]!;
    const colors = resolveThemeColors("smashPulse", "dark");
    expect(props.tabBarPosition).toBe("bottom");
    expect(typeof props.tabBar).toBe("function");
    expect(props.screenOptions).toMatchObject({
      swipeEnabled: true,
      animationEnabled: true,
      lazy: true,
      sceneStyle: { backgroundColor: colors.background },
    });
  });

  it("keeps the tab order Contacts, Chats, Profile, Settings with labels", async () => {
    await render(<TabLayout />);
    expect(mockScreens.map((s) => s.name)).toEqual(["contacts", "chats", "profile", "settings"]);
    expect(mockScreens.map((s) => s.options?.tabBarLabel)).toEqual(["Contacts", "Chats", "Profile", "Settings"]);
  });

  it("redirects logged-out users to login instead of rendering tabs", async () => {
    mockAuth.isLoggedIn = false;
    await render(<TabLayout />);
    expect(mockTopTabsProps).toHaveLength(0);
  });
});

describe("SwipeTabBar works with expo-router's tab bar props", () => {
  const routes = [
    { key: "contacts-1", name: "contacts" },
    { key: "chats-1", name: "chats" },
    { key: "profile-1", name: "profile" },
    { key: "settings-1", name: "settings" },
  ];

  function barProps(index: number, defaultPrevented = false) {
    const descriptors = Object.fromEntries(
      routes.map((r) => [r.key, { options: { title: r.name[0]!.toUpperCase() + r.name.slice(1) } }]),
    );
    return {
      state: { index, routes },
      descriptors,
      emitter: { emit: jest.fn(() => ({ defaultPrevented })) },
      navigateToTab: jest.fn(),
      insets: { top: 0, right: 0, bottom: 0, left: 0 },
    };
  }

  it("pressing another tab emits tabPress and switches with navigateToTab(route.key)", async () => {
    const props = barProps(1);
    const view = await render(<SwipeTabBar {...(props as unknown as React.ComponentProps<typeof SwipeTabBar>)} />);
    await fireEvent.press(view.getByTestId("tab-profile"));
    expect(props.emitter.emit).toHaveBeenCalledWith({
      type: "tabPress",
      target: "profile-1",
      canPreventDefault: true,
    });
    expect(props.navigateToTab).toHaveBeenCalledWith("profile-1");
  });

  it("does not navigate when tabPress is prevented or the tab is already focused", async () => {
    const prevented = barProps(1, true);
    const a = await render(<SwipeTabBar {...(prevented as unknown as React.ComponentProps<typeof SwipeTabBar>)} />);
    await fireEvent.press(a.getByTestId("tab-settings"));
    expect(prevented.navigateToTab).not.toHaveBeenCalled();

    const focused = barProps(1);
    const b = await render(<SwipeTabBar {...(focused as unknown as React.ComponentProps<typeof SwipeTabBar>)} />);
    await fireEvent.press(b.getByTestId("tab-chats"));
    expect(focused.emitter.emit).toHaveBeenCalled();
    expect(focused.navigateToTab).not.toHaveBeenCalled();
  });

  it("marks the focused tab as selected for accessibility", async () => {
    const view = await render(<SwipeTabBar {...(barProps(2) as unknown as React.ComponentProps<typeof SwipeTabBar>)} />);
    expect(view.getByTestId("tab-profile").props.accessibilityState).toMatchObject({ selected: true });
    expect(view.getByTestId("tab-chats").props.accessibilityState).toMatchObject({ selected: false });
  });
});
