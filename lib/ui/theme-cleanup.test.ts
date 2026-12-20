import fs from "node:fs";
import path from "node:path";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { beforeEach, describe, expect, it, vi } from "vitest";

const setBackgroundColorAsync = vi.fn<(color: string) => Promise<void>>();
vi.mock("@react-navigation/native", () => ({
  DarkTheme: { dark: true, colors: {} },
  DefaultTheme: { dark: false, colors: {} },
}));

vi.mock("expo-system-ui", () => ({
  setBackgroundColorAsync: (color: string) => setBackgroundColorAsync(color),
}));

import { APP_THEMES, resolveThemeColors, type AppColorScheme } from "@/constants/theme";
import { syncSystemBackgroundColor } from "@/hooks/use-sync-system-background";
import { contrastRatio } from "@/lib/ui/contrast";
import { parseStoredThemeId, useThemeStore } from "@/stores/theme-store";

const REPO_ROOT = path.resolve(__dirname, "..", "..");

function walkTsFiles(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walkTsFiles(full, out);
    else if (/\.(ts|tsx)$/.test(ent.name) && !ent.name.endsWith(".test.ts") && !ent.name.endsWith(".test.tsx")) {
      out.push(full);
    }
  }
  return out;
}

const REQUIRED_TOKENS: (keyof AppColorScheme)[] = [
  "text",
  "textSecondary",
  "textMuted",
  "background",
  "backgroundSecondary",
  "surface",
  "surfaceElevated",
  "surfaceBorder",
  "tint",
  "tintMuted",
  "primary",
  "onPrimary",
  "link",
  "icon",
  "tabIconDefault",
  "tabIconSelected",
  "success",
  "error",
  "warning",
  "onError",
  "onSuccess",
  "onWarning",
  "onTint",
  "errorSurface",
  "errorBorder",
  "warningSurface",
  "warningBorder",
  "successSurface",
  "successBorder",
  "infoSurface",
  "infoBorder",
  "overlay",
  "overlaySubtle",
  "shadow",
  "mediaBackdrop",
  "mediaOverlay",
  "mediaText",
  "mediaTextMuted",
  "qrBackground",
];

describe("theme architecture & cleanup (N4-03, N4-04, N4-05)", () => {
  beforeEach(async () => {
    setBackgroundColorAsync.mockReset();
    setBackgroundColorAsync.mockResolvedValue(undefined);
    await AsyncStorage.removeItem("smash_theme_palette_v1");
    useThemeStore.setState({ themeId: "smashPulse", mode: "light", ready: false });
  });

  it("resolves all required semantic tokens with readable contrast across every palette and mode", () => {
    for (const theme of APP_THEMES) {
      for (const mode of ["light", "dark"] as const) {
        const colors = resolveThemeColors(theme.id, mode);
        for (const token of REQUIRED_TOKENS) {
          expect(colors[token], `${theme.id} ${mode} missing ${token}`).toBeTruthy();
        }
        expect(contrastRatio(colors.onError, colors.error)).toBeGreaterThanOrEqual(4.5);
        expect(contrastRatio(colors.onSuccess, colors.success)).toBeGreaterThanOrEqual(4.5);
        expect(contrastRatio(colors.onWarning, colors.warning)).toBeGreaterThanOrEqual(4.5);
        expect(contrastRatio(colors.onTint, colors.tint)).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it("parses both Zustand persist JSON and legacy plain-string theme IDs without clobbering storage", async () => {
    expect(parseStoredThemeId("aurora")).toBe("aurora");
    expect(parseStoredThemeId(JSON.stringify({ state: { themeId: "cyberTeal" }, version: 0 }))).toBe("cyberTeal");
    expect(parseStoredThemeId("not-a-real-theme")).toBeNull();
    expect(parseStoredThemeId("{bad-json")).toBeNull();
    expect(parseStoredThemeId(null)).toBeNull();

    const getItemSpy = vi.spyOn(AsyncStorage, "getItem").mockResolvedValueOnce("midnightGold");
    await useThemeStore.getState().initializeTheme();
    getItemSpy.mockRestore();
    expect(useThemeStore.getState().themeId).toBe("midnightGold");
    expect(useThemeStore.getState().ready).toBe(true);

    useThemeStore.getState().setThemeId("emberGlow");
    expect(useThemeStore.getState().themeId).toBe("emberGlow");
  });

  it("syncs native root background via expo-system-ui and swallows unsupported-environment errors", async () => {
    const lightBg = resolveThemeColors("smashPulse", "light").background;
    const darkBg = resolveThemeColors("aurora", "dark").background;

    await syncSystemBackgroundColor(lightBg);
    await syncSystemBackgroundColor(darkBg);
    expect(setBackgroundColorAsync).toHaveBeenNthCalledWith(1, lightBg);
    expect(setBackgroundColorAsync).toHaveBeenNthCalledWith(2, darkBg);

    setBackgroundColorAsync.mockRejectedValueOnce(new Error("not available in test"));
    await expect(syncSystemBackgroundColor(darkBg)).resolves.toBeUndefined();
  });

  it("removes ThemePaletteProvider and leaves no dead references (N4-03)", () => {
    expect(fs.existsSync(path.join(REPO_ROOT, "providers/theme-palette-provider.tsx"))).toBe(false);
    const dirs = ["app", "components", "hooks", "stores", "lib"];
    const deadRefs: string[] = [];
    for (const dir of dirs) {
      for (const file of walkTsFiles(path.join(REPO_ROOT, dir))) {
        const text = fs.readFileSync(file, "utf8");
        if (/ThemePaletteProvider|useThemePalette|theme-palette-provider/.test(text)) {
          deadRefs.push(path.relative(REPO_ROOT, file));
        }
      }
    }
    expect(deadRefs).toEqual([]);
  });

  it("guards app/ and components/ against hardcoded hex or static rgb/rgba color literals (N4-04)", () => {
    const staticColorRe = /#[0-9a-fA-F]{3,8}\b|rgba?\s*\(\s*\d+/;
    const violations: string[] = [];
    for (const root of ["app", "components"]) {
      for (const file of walkTsFiles(path.join(REPO_ROOT, root))) {
        const lines = fs.readFileSync(file, "utf8").split("\n");
        lines.forEach((line, idx) => {
          const trimmed = line.trim();
          if (trimmed.startsWith("//") || trimmed.startsWith("*")) return;
          if (staticColorRe.test(line)) {
            violations.push(`${path.relative(REPO_ROOT, file)}:${idx + 1}: ${trimmed}`);
          }
        });
      }
    }
    expect(violations).toEqual([]);
  });
});
