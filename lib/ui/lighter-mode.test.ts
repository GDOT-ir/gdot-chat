import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";

import { settingsSections } from "@/constants/profile-data";
import {
  LIGHTER_LIST_DRAW_DISTANCE,
  LIGHTER_MODE_TOGGLE_ID,
  NORMAL_LIST_DRAW_DISTANCE,
  listDrawDistance,
  resolveLighterMode,
  videoAutoplayAllowed,
} from "./lighter-mode";

describe("lighter mode decisions", () => {
  it("keeps the saved switch id so existing settings and backups still apply", () => {
    expect(LIGHTER_MODE_TOGGLE_ID).toBe("fast-mode");
  });

  it("shows Lighter mode in the normal settings list", () => {
    const experience = settingsSections.find((section) => section.id === "experience");
    const item = experience?.items.find((entry) => entry.id === "fast-mode");
    expect(item?.title).toBe("Lighter mode");
    expect(item?.subtitle).toBe("Fewer animations and effects, for slower phones");
    expect(item?.hasToggle).toBe(true);
  });

  it("reduces animations when the switch or the phone setting is on", () => {
    expect(resolveLighterMode(false, false)).toEqual({
      switchOn: false,
      systemReduceMotion: false,
      reduceAnimations: false,
      lighterInterface: false,
    });
    expect(resolveLighterMode(true, false).reduceAnimations).toBe(true);
    expect(resolveLighterMode(true, false).lighterInterface).toBe(true);
    expect(resolveLighterMode(false, true).reduceAnimations).toBe(true);
    expect(resolveLighterMode(false, true).lighterInterface).toBe(false);
    expect(resolveLighterMode(true, true).reduceAnimations).toBe(true);
    expect(resolveLighterMode(true, true).lighterInterface).toBe(true);
  });

  it("loads fewer list previews only for the lighter interface", () => {
    expect(listDrawDistance(false)).toBe(NORMAL_LIST_DRAW_DISTANCE);
    expect(listDrawDistance(true)).toBe(LIGHTER_LIST_DRAW_DISTANCE);
    expect(LIGHTER_LIST_DRAW_DISTANCE).toBeLessThan(NORMAL_LIST_DRAW_DISTANCE);
    expect(NORMAL_LIST_DRAW_DISTANCE).toBe(280);
  });

  it("turns automatic video playback off in lighter mode without changing the saved preference", () => {
    expect(videoAutoplayAllowed(true, false)).toBe(true);
    expect(videoAutoplayAllowed(false, false)).toBe(false);
    expect(videoAutoplayAllowed(true, true)).toBe(false);
    expect(videoAutoplayAllowed(false, true)).toBe(false);
  });
});

describe("lighter mode shadow coverage", () => {
  const roots = ["app", "components"];
  const allowedWithoutOverride = new Set<string>([
    // Stacking order for the privacy cover, not a visual shadow.
    "components/privacy-cover.tsx",
  ]);

  function walk(dir: string, out: string[]) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full, out);
      else if (/\.(tsx|ts)$/.test(entry.name) && !entry.name.includes(".test.")) out.push(full);
    }
  }

  it("routes every shadow and blur through the central lighter-mode switch", () => {
    const files: string[] = [];
    for (const root of roots) walk(path.join(process.cwd(), root), files);
    const missing: string[] = [];
    for (const file of files) {
      const rel = path.relative(process.cwd(), file);
      if (allowedWithoutOverride.has(rel)) continue;
      const source = fs.readFileSync(file, "utf8");
      const hasShadow = /shadowOpacity\s*:/.test(source) || /boxShadow\s*:/.test(source);
      const hasBlur = /<BlurView\b/.test(source);
      if (!hasShadow && !hasBlur) continue;
      if (!source.includes("useLighterMode")) missing.push(rel);
    }
    expect(missing).toEqual([]);
  });
});
