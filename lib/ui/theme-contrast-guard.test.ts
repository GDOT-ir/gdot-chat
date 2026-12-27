/**
 * Theme contrast guard: every palette x light/dark (all 32 themes) must meet WCAG 2.1
 * contrast on the key text and control pairs. No exception list: every theme must pass.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

import { APP_THEMES, resolveThemeColors, type AppColorScheme } from "@/constants/theme";
import { contrastRatio } from "@/lib/ui/contrast";
import { flattenColor, tabActivePillColor, TEXT_MIN_CONTRAST, UI_MIN_CONTRAST } from "@/lib/ui/theme-contrast";

vi.mock("expo-router", () => ({
  DarkTheme: { dark: true, colors: {} },
  DefaultTheme: { dark: false, colors: {} },
}));


const MODES = ["light", "dark"] as const;
const REPO_ROOT = path.resolve(__dirname, "..", "..");

type Pair = { fg: string; bg: string; behind?: string; min: number };

function textPairs(c: AppColorScheme): Record<string, Pair> {
  const pairs: Record<string, Pair> = {};
  const surfaces = ["background", "backgroundSecondary", "surface", "surfaceElevated"] as const;
  for (const token of ["text", "textSecondary", "textMuted", "icon"] as const) {
    for (const s of surfaces) pairs[token + " on " + s] = { fg: c[token], bg: c[s], behind: c.background, min: TEXT_MIN_CONTRAST };
  }
  pairs["onPrimary on primary"] = { fg: c.onPrimary, bg: c.primary, min: TEXT_MIN_CONTRAST };
  pairs["onTint on tint"] = { fg: c.onTint, bg: c.tint, min: TEXT_MIN_CONTRAST };
  pairs["onError on error"] = { fg: c.onError, bg: c.error, min: TEXT_MIN_CONTRAST };
  pairs["onSuccess on success"] = { fg: c.onSuccess, bg: c.success, min: TEXT_MIN_CONTRAST };

  const pill = tabActivePillColor(c.primary, c.surfaceElevated, c.background);
  pairs["selected tab label/icon on active pill"] = { fg: c.tabIconSelected, bg: pill, min: TEXT_MIN_CONTRAST };
  pairs["inactive tab label/icon on tab bar"] = {
    fg: c.tabIconDefault,
    bg: flattenColor(c.surfaceElevated, c.background),
    min: TEXT_MIN_CONTRAST,
  };

  for (const token of ["tint", "link", "success", "error"] as const) {
    for (const s of surfaces) pairs[token + " text on " + s] = { fg: c[token], bg: c[s], behind: c.background, min: TEXT_MIN_CONTRAST };
  }

  // Headers use colors.text on colors.surface / surfaceElevated / background (covered above too).
  pairs["header title on header surface"] = { fg: c.text, bg: c.surface, behind: c.background, min: TEXT_MIN_CONTRAST };

  for (const s of ["surface", "surfaceElevated"] as const) {
    pairs["off switch track vs " + s] = { fg: c.switchTrackOff, bg: c[s], behind: c.background, min: UI_MIN_CONTRAST };
  }
  pairs["off switch thumb vs off track"] = { fg: c.switchThumbOff, bg: c.switchTrackOff, min: UI_MIN_CONTRAST };
  return pairs;
}

describe("theme contrast guard (all palettes x light/dark)", () => {
  it("covers all 16 palettes in both modes", () => {
    expect(APP_THEMES.length).toBe(16);
  });

  for (const theme of APP_THEMES) {
    for (const mode of MODES) {
      it(theme.id + " " + mode + ": key color pairs meet WCAG contrast", () => {
        const pairs = textPairs(resolveThemeColors(theme.id, mode));
        const failures = Object.entries(pairs)
          .map(([name, p]) => ({ name, ratio: contrastRatio(p.fg, p.bg, p.behind ?? "#FFFFFF"), min: p.min }))
          .filter((x) => x.ratio < x.min)
          .map((x) => x.name + " = " + x.ratio.toFixed(2) + " < " + x.min);
        expect(failures).toEqual([]);
      });
    }
  }

  it("components use the tokens the guard checks", () => {
    const tabBar = readFileSync(path.join(REPO_ROOT, "components/swipe-tab-bar.tsx"), "utf8");
    expect(tabBar).toContain("opacity: TAB_ACTIVE_PILL_OPACITY");
    expect(tabBar).toContain("colors.tabIconSelected");
    expect(tabBar).toContain("colors.tabIconDefault");

    const row = readFileSync(path.join(REPO_ROOT, "components/settings-row.tsx"), "utf8");
    expect(row).toContain("false: colors.switchTrackOff");
    expect(row).toContain("colors.switchThumbOff");

    const invite = readFileSync(path.join(REPO_ROOT, "components/chat/group-invite-banner.tsx"), "utf8");
    expect(invite).toContain("color: colors.onPrimary");
    expect(invite).not.toContain("colors.onTint");
  });
});
