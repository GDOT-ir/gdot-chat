/**
 * Navigation theme wiring (onboarding dark-mode contrast bug).
 *
 * Expo Router ships its own copy of React Navigation with its own ThemeContext. A ThemeProvider
 * imported from "@react-navigation/native" writes to a different context, so every Stack fell back
 * to React Navigation's DefaultTheme (light grey background, white header). The nested (auth)
 * stack had no contentStyle of its own, so in dark mode its screens were light grey while their
 * text used the dark palette's near-white colors.
 */
import { readFileSync } from "node:fs";
import path from "node:path";

import { act, render } from "@testing-library/react-native";
import React from "react";

import AuthLayout from "@/app/(auth)/_layout";
import { APP_THEMES, buildNavigationTheme, resolveThemeColors, type ThemeId } from "@/constants/theme";
import { useThemeStore } from "@/stores/theme-store";


type StackOptions = {
  contentStyle?: { backgroundColor?: string };
  headerStyle?: { backgroundColor?: string };
  headerTintColor?: string;
  headerShown?: boolean;
};

const mockCapturedOptions: StackOptions[] = [];

jest.mock("expo-router", () => {
  const ReactMod = require("react");
  function Stack({ screenOptions, children }: { screenOptions?: StackOptions; children?: React.ReactNode }) {
    if (screenOptions) mockCapturedOptions.push(screenOptions);
    return ReactMod.createElement(ReactMod.Fragment, null, children);
  }
  Stack.Screen = function Screen() {
    return null;
  };
  return {
    __esModule: true,
    Stack,
    ThemeProvider: function ThemeProvider({ children }: { children?: React.ReactNode }) {
      return ReactMod.createElement(ReactMod.Fragment, null, children);
    },
    useRouter: () => ({ push: jest.fn(), replace: jest.fn(), back: jest.fn() }),
    usePathname: () => "/",
    DarkTheme: { dark: true, colors: {} },
    DefaultTheme: { dark: false, colors: {} },
  };
});

const repoRoot = path.resolve(__dirname, "..", "..");
const rootLayoutSrc = readFileSync(path.join(repoRoot, "app", "_layout.tsx"), "utf8");
const authLayoutSrc = readFileSync(path.join(repoRoot, "app", "(auth)", "_layout.tsx"), "utf8");

const MODES = ["light", "dark"] as const;
const CASES: [string, ThemeId, (typeof MODES)[number]][] = APP_THEMES.flatMap((t) =>
  MODES.map((mode) => [`${t.id} ${mode}`, t.id, mode] as [string, ThemeId, (typeof MODES)[number]]),
);

/** React Navigation DefaultTheme values the stacks used when the app theme never reached them. */
const DEFAULT_THEME_BACKGROUND = "rgb(242, 242, 242)";
const DEFAULT_THEME_CARD = "rgb(255, 255, 255)";

function setTheme(themeId: ThemeId, mode: "light" | "dark") {
  useThemeStore.setState({ themeId, mode, ready: true });
}

/** Extracts the root <Stack screenOptions={{ ... }}> object literal from app/_layout.tsx. */
function rootStackScreenOptionsSource(): string {
  const start = rootLayoutSrc.indexOf("<Stack\n");
  const fallbackStart = start >= 0 ? start : rootLayoutSrc.indexOf("<Stack ");
  expect(fallbackStart).toBeGreaterThanOrEqual(0);
  const optsStart = rootLayoutSrc.indexOf("screenOptions={{", fallbackStart);
  expect(optsStart).toBeGreaterThan(fallbackStart);
  const end = rootLayoutSrc.indexOf("}}", optsStart);
  return rootLayoutSrc.slice(optsStart, end);
}

beforeEach(() => {
  mockCapturedOptions.length = 0;
});

describe("ThemeProvider comes from expo-router", () => {
  it("app/_layout.tsx imports ThemeProvider from expo-router, not @react-navigation/native", () => {
    expect(rootLayoutSrc).toMatch(/import\s*\{[^}]*\bThemeProvider\b[^}]*\}\s*from\s*["']expo-router["']/);
    expect(rootLayoutSrc).not.toMatch(/import\s*\{[^}]*\bThemeProvider\b[^}]*\}\s*from\s*["']@react-navigation\/native["']/);
  });

  it("expo-router's ThemeProvider and its Stack use the same vendored ThemeContext, unlike @react-navigation/native", () => {
    const nm = path.join(repoRoot, "node_modules");
    const routerProvider = readFileSync(
      path.join(nm, "expo-router", "build", "react-navigation", "core", "theming", "ThemeProvider.js"),
      "utf8",
    );
    const routerUseTheme = readFileSync(
      path.join(nm, "expo-router", "build", "react-navigation", "core", "theming", "useTheme.js"),
      "utf8",
    );
    const stackView = readFileSync(
      path.join(nm, "expo-router", "build", "react-navigation", "native-stack", "views", "NativeStackView.native.js"),
      "utf8",
    );
    const routerNativeIndex = readFileSync(path.join(nm, "expo-router", "build", "react-navigation", "native", "index.js"), "utf8");
    const standaloneNativeIndex = readFileSync(path.join(nm, "@react-navigation", "native", "lib", "module", "index.js"), "utf8");

    // Provider and consumer inside expo-router share ./ThemeContext.
    expect(routerProvider).toMatch(/require\(["']\.\/ThemeContext["']\)/);
    expect(routerUseTheme).toMatch(/require\(["']\.\/ThemeContext["']\)/);
    // The native stack reads useTheme from expo-router's vendored navigation.
    expect(stackView).toMatch(/_native = require\(["']\.\.\/\.\.\/native["']\)/);
    expect(routerNativeIndex).toMatch(/require\(["']\.\.\/core["']\)/);
    // The standalone package re-exports @react-navigation/core, a separate context.
    expect(standaloneNativeIndex).toMatch(/@react-navigation\/core/);
    expect(standaloneNativeIndex).not.toMatch(/expo-router/);
  });

  it("root layout passes the app navigation theme to that provider", () => {
    expect(rootLayoutSrc).toMatch(/<ThemeProvider\s+value=\{navigationTheme\}>/);
    expect(rootLayoutSrc).toMatch(/buildNavigationTheme\(mode, colors\)/);
  });
});

describe("root Stack screenOptions follow the app palette", () => {
  const opts = rootStackScreenOptionsSource();

  it("sets themed content background, header background and header tint", () => {
    expect(opts).toMatch(/contentStyle:\s*\{\s*backgroundColor:\s*colors\.background\s*\}/);
    expect(opts).toMatch(/headerStyle:\s*\{\s*backgroundColor:\s*colors\.surface\s*\}/);
    expect(opts).toMatch(/headerTintColor:\s*colors\.text/);
  });

  it.each(CASES)("%s: header background token equals buildNavigationTheme card color", (_n, themeId, mode) => {
    const colors = resolveThemeColors(themeId, mode);
    const nav = buildNavigationTheme(mode, colors);
    expect(nav.colors.card).toBe(colors.surface);
    expect(nav.colors.background).toBe(colors.background);
    expect(nav.colors.text).toBe(colors.text);
  });
});

describe("auth Stack screenOptions follow the active palette", () => {
  it.each(CASES)("%s: content, header and tint use theme tokens", async (_n, themeId, mode) => {
    setTheme(themeId, mode);
    const colors = resolveThemeColors(themeId, mode);
    const nav = buildNavigationTheme(mode, colors);

    await render(<AuthLayout />);

    expect(mockCapturedOptions).toHaveLength(1);
    const opts = mockCapturedOptions[0]!;
    expect(opts.headerShown).toBe(true);
    expect(opts.contentStyle?.backgroundColor).toBe(colors.background);
    expect(opts.headerStyle?.backgroundColor).toBe(nav.colors.card);
    expect(opts.headerTintColor).toBe(colors.text);
  });

  it.each(MODES)("%s: smashPulse auth screens never fall back to DefaultTheme colors in dark mode", async (mode) => {
    setTheme("smashPulse", mode);
    await render(<AuthLayout />);
    const opts = mockCapturedOptions[0]!;
    if (mode === "dark") {
      expect(opts.contentStyle?.backgroundColor).not.toBe(DEFAULT_THEME_BACKGROUND);
      expect(opts.headerStyle?.backgroundColor).not.toBe(DEFAULT_THEME_CARD);
      expect(opts.contentStyle?.backgroundColor).toBe("#0C0410");
    } else {
      expect(opts.contentStyle?.backgroundColor).toBe(resolveThemeColors("smashPulse", "light").background);
    }
  });

  it("re-renders with the new palette when the mode switches from light to dark", async () => {
    setTheme("smashPulse", "light");
    const view = await render(<AuthLayout />);
    expect(mockCapturedOptions.at(-1)?.contentStyle?.backgroundColor).toBe(
      resolveThemeColors("smashPulse", "light").background,
    );
    await act(() => {
      setTheme("smashPulse", "dark");
    });
    await view.rerender(<AuthLayout />);
    expect(mockCapturedOptions.at(-1)?.contentStyle?.backgroundColor).toBe(
      resolveThemeColors("smashPulse", "dark").background,
    );
    expect(mockCapturedOptions.at(-1)?.headerTintColor).toBe(resolveThemeColors("smashPulse", "dark").text);
  });

  it("auth layout source sets all three themed options", () => {
    expect(authLayoutSrc).toMatch(/contentStyle:\s*\{\s*backgroundColor:\s*colors\.background\s*\}/);
    expect(authLayoutSrc).toMatch(/headerStyle:\s*\{\s*backgroundColor:\s*colors\.surface\s*\}/);
    expect(authLayoutSrc).toMatch(/headerTintColor:\s*colors\.text/);
  });
});
